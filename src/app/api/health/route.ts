import { NextResponse } from "next/server"
import { prisma } from "@/lib/prisma"
import { supabase } from "@/lib/supabase"

export const dynamic = 'force-dynamic'

const PRISMA_TIMEOUT_MS = 5_000

// Supabase JS Client 経由で書き込み操作を行うことで、
// Supabase がアクティビティとして確実に検出する
async function checkSupabase() {
  const timestamp = new Date().toISOString()
  const id = crypto.randomUUID()

  // HealthCheckテーブルにレコードを挿入（書き込み操作）
  const { error: insertError } = await supabase
    .from('HealthCheck')
    .insert({
      id,
      timestamp,
      source: 'github-actions'
    })

  if (insertError) {
    throw new Error(insertError.message)
  }

  // 統計情報の取得（読み取り操作）
  const { count: userCount, error: userError } = await supabase
    .from('User')
    .select('*', { count: 'exact', head: true })

  const { count: articleCount, error: articleError } = await supabase
    .from('Article')
    .select('*', { count: 'exact', head: true })

  if (userError || articleError) {
    // 書き込みはできているので、アクティビティとしては記録済み
    throw Object.assign(new Error(userError?.message || articleError?.message), {
      activityLogged: true,
    })
  }

  return { users: userCount, articles: articleCount }
}

// ログインや記事の操作はSupabaseのAPIではなくPrisma(DATABASE_URL)でDBに接続するため、
// その接続情報が正しいかも確認する(ここが誤っているとGoogleログインが500になる)
async function checkPrisma() {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Prisma did not respond within ${PRISMA_TIMEOUT_MS}ms`)),
          PRISMA_TIMEOUT_MS
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function GET() {
  const timestamp = new Date().toISOString()

  // 一方が失敗しても、もう一方(特にSupabaseへのアクティビティの記録)は必ず行う
  const [supabaseResult, prismaResult] = await Promise.allSettled([
    checkSupabase(),
    checkPrisma(),
  ])

  if (supabaseResult.status === "rejected") {
    console.error("Health check failed (Supabase):", supabaseResult.reason)
  }
  if (prismaResult.status === "rejected") {
    // 接続先のホスト名などを含むことがあるため、詳細はログにだけ出す
    console.error("Health check failed (Prisma):", prismaResult.reason)
  }

  const supabaseOk = supabaseResult.status === "fulfilled"
  const prismaOk = prismaResult.status === "fulfilled"
  const supabaseError = supabaseOk ? undefined : supabaseResult.reason

  const body = {
    status: supabaseOk && prismaOk ? "ok" : "error",
    timestamp,
    database: supabaseOk ? "connected" : "disconnected",
    prisma: prismaOk ? "connected" : "disconnected",
    activityLogged:
      supabaseOk || (supabaseError as { activityLogged?: boolean })?.activityLogged === true,
    ...(supabaseOk ? { stats: supabaseResult.value } : {}),
    ...(supabaseOk && prismaOk
      ? {}
      : {
          errors: {
            ...(supabaseOk
              ? {}
              : {
                  supabase:
                    supabaseError instanceof Error ? supabaseError.message : "Unknown error",
                }),
            ...(prismaOk ? {} : { prisma: "DATABASE_URL での接続に失敗しました" }),
          },
        }),
  }

  return NextResponse.json(body, { status: supabaseOk && prismaOk ? 200 : 500 })
}
