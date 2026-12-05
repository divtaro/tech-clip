// クリップボードから貼り付ける文字列を読み取る。
// iOSの共有シートやサイトの「URLをコピー」ボタンは、URLをテキストではなく
// リンク(text/uri-list)としてだけクリップボードに入れることがあり、
// その場合 readText() は空文字を返すため、read() で種類ごとに読み取る。
//
// Safari はユーザー操作から同期的に呼ばれた Clipboard API しか許可しないため、
// クリックのハンドラの中で直接呼び出すこと。
export async function readClipboardText(
  clipboard: Clipboard = navigator.clipboard,
): Promise<string> {
  if (typeof clipboard.read !== "function") {
    return (await clipboard.readText()).trim()
  }

  const items = await clipboard.read()
  for (const type of ["text/plain", "text/uri-list"]) {
    for (const item of items) {
      if (!item.types.includes(type)) continue
      const text = await (await item.getType(type)).text()
      const value = type === "text/uri-list" ? firstUri(text) : text.trim()
      if (value) return value
    }
  }
  return ""
}

// text/uri-list は1行に1つのURIで、# で始まる行はコメント
function firstUri(uriList: string): string {
  return (
    uriList
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("#")) ?? ""
  )
}
