// リンクや画像として扱ってよい http/https のURLかどうか
// javascript: や data: などをリンクにするとクリックでスクリプトが実行されるため、それ以外は拒否する
export function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value)
    return protocol === "http:" || protocol === "https:"
  } catch {
    return false
  }
}
