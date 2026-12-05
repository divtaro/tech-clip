import { lookup as dnsLookup, type LookupAddress } from "node:dns"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import { BlockList, isIP, type LookupFunction } from "node:net"

// ユーザーが入力したURLをサーバーから取得するためのfetch。
// 内部ネットワークやクラウドのメタデータ(169.254.169.254)へのリクエスト(SSRF)を防ぐため、
// 接続する直前に名前解決したIPアドレスを検査する。リダイレクト先も1回ずつ検査する。

export class UnsafeUrlError extends Error {
  name = "UnsafeUrlError"
}

const blockedAddresses = new BlockList()
for (const [network, prefix] of [
  ["0.0.0.0", 8], // 「このネットワーク」
  ["10.0.0.0", 8], // プライベート
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // ループバック
  ["169.254.0.0", 16], // リンクローカル(クラウドのメタデータを含む)
  ["172.16.0.0", 12], // プライベート
  ["192.0.0.0", 24], // IETF予約
  ["192.0.2.0", 24], // ドキュメント用
  ["192.88.99.0", 24], // 6to4リレー
  ["192.168.0.0", 16], // プライベート
  ["198.18.0.0", 15], // ベンチマーク用
  ["198.51.100.0", 24], // ドキュメント用
  ["203.0.113.0", 24], // ドキュメント用
  ["224.0.0.0", 4], // マルチキャスト
  ["240.0.0.0", 4], // 予約・ブロードキャスト
] as const) {
  blockedAddresses.addSubnet(network, prefix, "ipv4")
}
for (const [network, prefix] of [
  ["::", 128], // 未指定
  ["::1", 128], // ループバック
  // IPv4射影(::ffff:0:0/96)はここに登録すると全IPv4に一致してしまうため、mappedIpv4で判定する
  ["64:ff9b::", 96], // NAT64(IPv4に変換されるため)
  ["64:ff9b:1::", 48], // ローカルNAT64
  ["100::", 64], // 破棄用
  ["2001::", 32], // Teredo
  ["2001:db8::", 32], // ドキュメント用
  ["2002::", 16], // 6to4(IPv4に変換されるため)
  ["fc00::", 7], // ユニークローカル
  ["fe80::", 10], // リンクローカル
  ["ff00::", 8], // マルチキャスト
] as const) {
  blockedAddresses.addSubnet(network, prefix, "ipv6")
}

// IPv4射影アドレス(::ffff:a.b.c.d / ::ffff:7f00:1)をIPv4アドレスに戻す
function mappedIpv4(address: string): string | null {
  const match = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(address)
  if (!match) return null
  if (match[1]) return match[1]
  const high = parseInt(match[2], 16)
  const low = parseInt(match[3], 16)
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".")
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !blockedAddresses.check(address, "ipv4")
  if (family === 6) {
    const ipv4 = mappedIpv4(address)
    if (ipv4) return isPublicAddress(ipv4)
    return !blockedAddresses.check(address, "ipv6")
  }
  return false
}

type Options = {
  maxRedirects?: number
  timeoutMs?: number
  maxBytes?: number
  // テストでローカルのサーバーを使うためだけに差し替える
  isAllowedAddress?: (address: string) => boolean
  allowedPorts?: number[]
}

const DEFAULT_PORTS = { "http:": 80, "https:": 443 } as const

function checkUrl(url: URL, options: Required<Options>) {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UnsafeUrlError("http/https以外のURLは取得できません")
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError("認証情報を含むURLは取得できません")
  }
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[url.protocol]
  if (!options.allowedPorts.includes(port)) {
    throw new UnsafeUrlError("標準以外のポートは取得できません")
  }
  // IPアドレスで指定された場合は名前解決が行われないため、ここで検査する
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1")
  if (isIP(host) && !options.isAllowedAddress(host)) {
    throw new UnsafeUrlError("内部ネットワークのアドレスは取得できません")
  }
}

// 名前解決の結果を検査してから接続させる(検査と接続の間に結果が変わる攻撃も防げる)
function createLookup(isAllowedAddress: (address: string) => boolean): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    dnsLookup(hostname, { ...lookupOptions, all: true }, (error, addresses: LookupAddress[]) => {
      if (error) return callback(error, "", 0)
      if (addresses.length === 0 || !addresses.every((a) => isAllowedAddress(a.address))) {
        return callback(
          Object.assign(new UnsafeUrlError("内部ネットワークのアドレスは取得できません"), {
            code: "EUNSAFEADDRESS",
          }),
          "",
          0,
        )
      }
      if (lookupOptions.all) {
        ;(callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses)
      } else {
        callback(null, addresses[0].address, addresses[0].family)
      }
    })
  }
}

function requestOnce(url: URL, options: Required<Options>, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; TechClipBot/1.0)",
          Accept: "text/html,application/xhtml+xml",
          "Accept-Encoding": "identity",
        },
        lookup: createLookup(options.isAllowedAddress),
        signal,
      },
      resolve,
    )
    request.on("error", (error) => {
      // lookupで拒否したエラーはそのまま返す
      const cause = (error as { cause?: unknown }).cause
      reject(cause instanceof UnsafeUrlError ? cause : error)
    })
    request.end()
  })
}

async function readBody(response: IncomingMessage, maxBytes: number) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response) {
    const buffer = chunk as Buffer
    chunks.push(buffer.subarray(0, maxBytes - size))
    size += buffer.length
    // OGPは<head>にあるので、上限を超えた分は読まずに打ち切る
    if (size >= maxBytes) {
      response.destroy()
      break
    }
  }
  return Buffer.concat(chunks).toString("utf-8")
}

export async function fetchPublicPage(
  input: string,
  {
    maxRedirects = 5,
    timeoutMs = 10_000,
    maxBytes = 2 * 1024 * 1024,
    isAllowedAddress = isPublicAddress,
    allowedPorts = [80, 443],
  }: Options = {},
): Promise<{ url: string; html: string }> {
  const options = { maxRedirects, timeoutMs, maxBytes, isAllowedAddress, allowedPorts }
  const signal = AbortSignal.timeout(timeoutMs)
  let url = new URL(input)

  for (let redirects = 0; ; redirects++) {
    checkUrl(url, options)
    const response = await requestOnce(url, options, signal)
    const status = response.statusCode ?? 0
    const location = response.headers.location

    if (status >= 300 && status < 400 && location) {
      response.resume()
      if (redirects >= maxRedirects) {
        throw new Error("リダイレクトが多すぎます")
      }
      url = new URL(location, url)
      continue
    }
    if (status < 200 || status >= 300) {
      response.resume()
      throw new Error(`URLの取得に失敗しました (${status})`)
    }
    return { url: url.href, html: await readBody(response, maxBytes) }
  }
}
