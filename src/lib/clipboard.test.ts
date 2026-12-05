// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { readClipboardText } from "./clipboard"

// 種類ごとの文字列からClipboardItem相当を作る
function item(data: Record<string, string>) {
  return {
    types: Object.keys(data),
    getType: vi.fn(async (type: string) => new Blob([data[type]], { type })),
  }
}

function clipboardWith(items: ReturnType<typeof item>[]) {
  return {
    read: vi.fn(async () => items),
    readText: vi.fn(async () => ""),
  } as unknown as Clipboard
}

describe("readClipboardText", () => {
  it("テキストとしてコピーされたURLを読み取る", async () => {
    const clipboard = clipboardWith([item({ "text/plain": " https://example.com/a \n" })])
    expect(await readClipboardText(clipboard)).toBe("https://example.com/a")
  })

  it("リンク(text/uri-list)としてだけコピーされたURLを読み取る", async () => {
    const clipboard = clipboardWith([
      item({ "text/uri-list": "# comment\r\nhttps://qiita.com/user/items/abc\r\nhttps://example.com/b" }),
    ])
    expect(await readClipboardText(clipboard)).toBe("https://qiita.com/user/items/abc")
  })

  it("テキストとリンクの両方があればテキストを優先する", async () => {
    const clipboard = clipboardWith([
      item({ "text/uri-list": "https://example.com/link", "text/plain": "https://example.com/text" }),
    ])
    expect(await readClipboardText(clipboard)).toBe("https://example.com/text")
  })

  it("テキストが空ならリンクを使う", async () => {
    const clipboard = clipboardWith([
      item({ "text/plain": "  ", "text/uri-list": "https://example.com/link" }),
    ])
    expect(await readClipboardText(clipboard)).toBe("https://example.com/link")
  })

  it("テキストもリンクもなければ空文字", async () => {
    const clipboard = clipboardWith([item({ "image/png": "png" })])
    expect(await readClipboardText(clipboard)).toBe("")
  })

  it("read()がなければreadText()を使う", async () => {
    const clipboard = { readText: vi.fn(async () => "https://example.com/c ") } as unknown as Clipboard
    expect(await readClipboardText(clipboard)).toBe("https://example.com/c")
  })

  it("読み取りを拒否されたらエラーにする", async () => {
    const clipboard = {
      read: vi.fn(async () => {
        throw new DOMException("denied", "NotAllowedError")
      }),
    } as unknown as Clipboard
    await expect(readClipboardText(clipboard)).rejects.toThrow("denied")
  })
})
