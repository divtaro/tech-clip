import { describe, expect, it } from "vitest"
import { createArticleSchema } from "./validations/article"
import { isHttpUrl } from "./url"

const article = (url: string) => ({
  url,
  title: null,
  description: null,
  ogImage: null,
  siteName: null,
  memo: null,
})

describe("isHttpUrl", () => {
  it.each(["https://example.com/a?b=1", "http://example.com", "HTTPS://EXAMPLE.COM/"])(
    "%s は許可",
    (url) => {
      expect(isHttpUrl(url)).toBe(true)
    },
  )

  it.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    " javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "ftp://example.com/",
    "mailto:a@example.com",
    "not a url",
    "",
  ])("%j は拒否", (url) => {
    expect(isHttpUrl(url)).toBe(false)
  })
})

describe("createArticleSchema", () => {
  it("http/httpsのURLは保存できる", () => {
    expect(createArticleSchema.safeParse(article("https://example.com/post")).success).toBe(true)
  })

  it.each([null, "https://example.com/a.png"])("画像URL %j は保存できる", (ogImage) => {
    expect(createArticleSchema.safeParse({ ...article("https://example.com/"), ogImage }).success).toBe(
      true,
    )
  })

  it("http/https以外の画像URLは保存できない", () => {
    const result = createArticleSchema.safeParse({
      ...article("https://example.com/"),
      ogImage: "javascript:alert(1)",
    })
    expect(result.success).toBe(false)
  })

  it.each(["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd"])(
    "%s は保存できない",
    (url) => {
      const result = createArticleSchema.safeParse(article(url))
      expect(result.success).toBe(false)
      expect(result.error?.issues[0].message).toBe("有効なURLを入力してください")
    },
  )
})
