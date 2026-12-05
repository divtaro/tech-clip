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
  ogImage: z.string().nullable(),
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
