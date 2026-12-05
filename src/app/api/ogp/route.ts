import { NextRequest, NextResponse } from "next/server"
import * as cheerio from "cheerio"
import { z } from "zod"
import { auth } from "@/lib/auth"
import { fetchPublicPage, PageFetchError, UnsafeUrlError } from "@/lib/public-fetch"
import { isHttpUrl } from "@/lib/url"

// 名前解決したアドレスを検査するためにNode.jsの機能を使う
export const runtime = "nodejs"

const urlSchema = z.object({
  url: z
    .string()
    .url("有効なURLを入力してください")
    .refine(isHttpUrl, "有効なURLを入力してください"),
})

// 相対パスの画像を取得先のURLから解決し、http/https以外は捨てる
function resolveImageUrl(value: string | undefined, baseUrl: string) {
  if (!value) return null
  try {
    const resolved = new URL(value, baseUrl).href
    return isHttpUrl(resolved) ? resolved : null
  } catch {
    return null
  }
}

export async function POST(request: NextRequest) {
  try {
    // 任意のURLをサーバーから取得させないよう、ログインしているユーザーだけに許可する
    const session = await auth()
    if (!session?.user?.id) {
      return NextResponse.json({ error: "認証が必要です" }, { status: 401 })
    }

    const body = await request.json().catch(() => null)
    const { url } = urlSchema.parse(body)

    const page = await fetchPublicPage(url)
    const $ = cheerio.load(page.html)

    // OGP情報を取得
    const ogTitle = $('meta[property="og:title"]').attr("content")
    const ogDescription = $('meta[property="og:description"]').attr("content")
    const ogImage = $('meta[property="og:image"]').attr("content")
    const ogSiteName = $('meta[property="og:site_name"]').attr("content")

    // フォールバック
    const title = ogTitle || $("title").text() || null
    const description =
      ogDescription || $('meta[name="description"]').attr("content") || null
    const image = resolveImageUrl(ogImage, page.url)
    const siteName = ogSiteName || new URL(url).hostname || null

    return NextResponse.json({
      title,
      description,
      ogImage: image,
      siteName,
    })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0].message },
        { status: 400 }
      )
    }

    if (error instanceof UnsafeUrlError) {
      return NextResponse.json(
        { error: "このURLからは情報を取得できません" },
        { status: 400 }
      )
    }

    // 取得先が404を返した、応答がないなど、こちらの不具合ではないのでエラーログは出さない
    if (error instanceof PageFetchError) {
      return NextResponse.json(
        { error: "URLの取得に失敗しました" },
        { status: 502 }
      )
    }

    console.error("OGP取得エラー:", error)
    return NextResponse.json(
      { error: "OGP情報の取得に失敗しました" },
      { status: 500 }
    )
  }
}
