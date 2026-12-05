import NextAuth from "next-auth"
import Google from "next-auth/providers/google"
import { PrismaAdapter } from "@auth/prisma-adapter"
import { prisma } from "@/lib/prisma"

export const { handlers, auth, signIn, signOut } = NextAuth({
  adapter: PrismaAdapter(prisma),
  providers: [
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      authorization: {
        params: {
          prompt: "consent",
          access_type: "offline",
          response_type: "code"
        }
      }
    }),
  ],
  pages: {
    signIn: "/login",
  },
  trustHost: true,
  // 開発環境（ngrok使用時）のみセキュアCookieを無効化
  // 本番環境では自動的にセキュアCookieが有効になる
  useSecureCookies: process.env.NODE_ENV === "production",
  callbacks: {
    // DBセッションの場合、sessionにはsessionTokenなどのDBの列が含まれる。
    // そのまま返すと /api/auth/session からJSで読めてしまうため、必要な項目だけ返す
    session({ session, user }) {
      return {
        expires: session.expires,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          image: user.image,
        },
      }
    },
  },
})
