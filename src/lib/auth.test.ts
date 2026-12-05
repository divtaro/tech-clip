// @vitest-environment node
import { describe, expect, it, vi } from "vitest"

const { nextAuth } = vi.hoisted(() => ({
  nextAuth: vi.fn((config: unknown) => ({ config, handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() })),
}))

vi.mock("next-auth", () => ({ default: nextAuth }))
vi.mock("@/lib/prisma", () => ({ prisma: {} }))

import "./auth"

type SessionCallback = (params: {
  session: Record<string, unknown>
  user: Record<string, unknown>
}) => Record<string, unknown>

const sessionCallback = (
  nextAuth.mock.calls[0][0] as { callbacks: { session: SessionCallback } }
).callbacks.session

describe("sessionコールバック", () => {
  const expires = new Date("2030-01-01T00:00:00Z")
  const user = {
    id: "user-1",
    name: "テスト",
    // 値の形式は問わないので、メールアドレスの形にしない
    email: "dummy-email",
    image: "dummy-image-url",
    emailVerified: null,
    createdAt: new Date(),
  }

  // Auth.jsはDBセッションの列とユーザーを合わせてsessionとして渡す
  const result = sessionCallback({
    session: {
      id: "session-1",
      sessionToken: "secret-session-token",
      userId: user.id,
      expires,
      user,
    },
    user,
  })

  it("クライアントに必要な項目だけを返す", () => {
    expect(result).toEqual({
      expires,
      user: { id: user.id, name: user.name, email: user.email, image: user.image },
    })
  })

  it("sessionTokenを含めない", () => {
    expect(JSON.stringify(result)).not.toContain("secret-session-token")
  })
})
