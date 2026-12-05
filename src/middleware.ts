import { NextRequest, NextResponse } from 'next/server'

const AUTH_COOKIE = 'basic-auth-verified'
// 多くのブラウザがCookieの寿命の上限としている400日
const AUTH_COOKIE_MAX_AGE = 60 * 60 * 24 * 400

const encoder = new TextEncoder()

// Cookieの値は「有効期限(UNIX秒).HMAC-SHA256の16進数」
// 鍵にはパスワードではなくAUTH_SECRETを使う(Cookieが漏れてもパスワードを総当たりできないように)
// 署名対象に資格情報を含めるので、ユーザー名かパスワードを変えると無効になる
function importSigningKey(secret: string) {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  )
}

function signedPayload(expiresAt: string, user: string, password: string) {
  return encoder.encode(`${AUTH_COOKIE}:${expiresAt}:${user}:${password}`)
}

async function createAuthCookieValue(secret: string, user: string, password: string) {
  const expiresAt = String(Math.floor(Date.now() / 1000) + AUTH_COOKIE_MAX_AGE)
  const signature = await crypto.subtle.sign(
    'HMAC',
    await importSigningKey(secret),
    signedPayload(expiresAt, user, password)
  )
  const hex = Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')
  return `${expiresAt}.${hex}`
}

async function isValidAuthCookie(value: string, secret: string, user: string, password: string) {
  const match = /^(\d+)\.([0-9a-f]{64})$/.exec(value)
  if (!match) return false

  const [, expiresAt, hex] = match
  if (Number(expiresAt) <= Date.now() / 1000) return false

  return crypto.subtle.verify(
    'HMAC',
    await importSigningKey(secret),
    Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16)),
    signedPayload(expiresAt, user, password)
  )
}

// Authorizationヘッダーを[ユーザー名, パスワード]に分解する
function parseBasicAuth(header: string | null) {
  const match = /^Basic +([A-Za-z0-9+/]+={0,2})$/i.exec(header ?? '')
  if (!match) return null

  try {
    const bytes = Uint8Array.from(atob(match[1]), (char) => char.charCodeAt(0))
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    // パスワードにはコロンを含められるので、最初のコロンで分割する
    const separator = decoded.indexOf(':')
    if (separator === -1) return null
    return [decoded.slice(0, separator), decoded.slice(separator + 1)] as const
  } catch {
    return null
  }
}

// 比較にかかる時間から一致状況が漏れないように、ハッシュ値を全バイト比較する
async function safeEqual(a: string, b: string) {
  const [left, right] = await Promise.all(
    [a, b].map(async (value) =>
      new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
    )
  )
  return left.reduce((diff, byte, i) => diff | (byte ^ right[i]), 0) === 0
}

function unauthorized(message: string) {
  return new NextResponse(message, {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="Secure Area", charset="UTF-8"',
    },
  })
}

export async function middleware(request: NextRequest) {
  const basicUser = process.env.BASIC_AUTH_USER
  const basicPassword = process.env.BASIC_AUTH_PASSWORD

  // Basic認証チェック（環境変数が設定されている場合のみ）
  if (!basicUser || !basicPassword) {
    return NextResponse.next()
  }

  // 未設定の場合はCookieを使わず、毎回Authorizationヘッダーで確認する
  const secret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET
  const authCookie = request.cookies.get(AUTH_COOKIE)

  // 署名と有効期限を検証できた場合のみスキップ
  if (
    secret &&
    authCookie &&
    (await isValidAuthCookie(authCookie.value, secret, basicUser, basicPassword))
  ) {
    return NextResponse.next()
  }

  const authorization = request.headers.get('authorization')
  if (!authorization) {
    return unauthorized('Authentication required')
  }

  const credentials = parseBasicAuth(authorization)
  if (!credentials) {
    return unauthorized('Invalid credentials')
  }

  const [userMatches, passwordMatches] = await Promise.all([
    safeEqual(credentials[0], basicUser),
    safeEqual(credentials[1], basicPassword),
  ])
  if (!userMatches || !passwordMatches) {
    return unauthorized('Invalid credentials')
  }

  const response = NextResponse.next()
  if (secret) {
    // 認証成功時、署名付きCookieをセット
    response.cookies.set(
      AUTH_COOKIE,
      await createAuthCookieValue(secret, basicUser, basicPassword),
      {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge: AUTH_COOKIE_MAX_AGE,
      }
    )
  }
  return response
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api/auth/ (NextAuth.js routes)
     * - _next/static/ (static files)
     * and except for exactly:
     * - api/health (Health check endpoint)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     */
    '/((?!api/auth/|api/health$|_next/static/|_next/image$|favicon\\.ico$).*)',
  ],
}
