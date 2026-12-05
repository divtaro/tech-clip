import { z } from "zod"
import { isHttpUrl } from "@/lib/url"

export const createArticleSchema = z.object({
  // javascript: などはリンクにするとスクリプトが実行されるため、http/httpsに限る
  url: z
    .string()
    .url("有効なURLを入力してください")
    .refine(isHttpUrl, "有効なURLを入力してください"),
  title: z.string().nullable(),
  description: z.string().nullable(),
  // 画像として表示するだけだが、リンクのURLと同じくhttp/httpsに揃える
  ogImage: z.string().refine(isHttpUrl, "有効な画像URLではありません").nullable(),
  siteName: z.string().nullable(),
  status: z.enum(["TO_READ", "READING", "COMPLETED"]).default("TO_READ"),
  memo: z.string().nullable(),
})

export const updateArticleSchema = z.object({
  status: z.enum(["TO_READ", "READING", "COMPLETED"]),
  memo: z.string().nullable(),
})

export type CreateArticleInput = z.infer<typeof createArticleSchema>
export type UpdateArticleInput = z.infer<typeof updateArticleSchema>
