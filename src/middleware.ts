import { NextRequest, NextResponse } from 'next/server'

const AUTH_COOKIE = 'basic-auth-verified'
// 多くのブラウザがCookieの寿命の上限としている400日
const AUTH_COOKIE_MAX_AGE = 60 * 60 * 24 * 400

// Cookieの値は「有効期限(UNIX秒).HMAC-SHA256の16進数」
// 鍵はBasic認証のパスワードなので、サーバー側の秘密を知らないと作れない
function importSigningKey(password: string) {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  )
}

function signedPayload(user: string, expiresAt: string) {
  return new TextEncoder().encode(`${AUTH_COOKIE}:${user}:${expiresAt}`)
}

async function createAuthCookieValue(user: string, password: string) {
  const expiresAt = String(Math.floor(Date.now() / 1000) + AUTH_COOKIE_MAX_AGE)
  const signature = await crypto.subtle.sign(
    'HMAC',
    await importSigningKey(password),
    signedPayload(user, expiresAt)
  )
  const hex = Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')
  return `${expiresAt}.${hex}`
}

async function isValidAuthCookie(value: string, user: string, password: string) {
  const match = /^(\d+)\.([0-9a-f]{64})$/.exec(value)
  if (!match) return false

  const [, expiresAt, hex] = match
  if (Number(expiresAt) <= Date.now() / 1000) return false

  return crypto.subtle.verify(
    'HMAC',
    await importSigningKey(password),
    Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16)),
    signedPayload(user, expiresAt)
  )
}

export async function middleware(request: NextRequest) {
  const basicUser = process.env.BASIC_AUTH_USER
  const basicPassword = process.env.BASIC_AUTH_PASSWORD

  // Basic認証チェック（環境変数が設定されている場合のみ）
  if (basicUser && basicPassword) {
    // Cookie確認（認証済みセッション）
    const authCookie = request.cookies.get(AUTH_COOKIE)

    // 署名と有効期限を検証できた場合のみスキップ
    if (authCookie && (await isValidAuthCookie(authCookie.value, basicUser, basicPassword))) {
      return NextResponse.next()
    }

    const basicAuth = request.headers.get('authorization')

    if (!basicAuth) {
      return new NextResponse('Authentication required', {
        status: 401,
        headers: {
          'WWW-Authenticate': 'Basic realm="Secure Area"',
        },
      })
    }

    try {
      const authValue = basicAuth.split(' ')[1]
      const [user, pwd] = atob(authValue).split(':')

      if (user !== basicUser || pwd !== basicPassword) {
        return new NextResponse('Invalid credentials', {
          status: 401,
          headers: {
            'WWW-Authenticate': 'Basic realm="Secure Area"',
          },
        })
      }

      // 認証成功時、署名付きCookieをセット
      const response = NextResponse.next()
      response.cookies.set(AUTH_COOKIE, await createAuthCookieValue(basicUser, basicPassword), {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge: AUTH_COOKIE_MAX_AGE,
      })
      return response
    } catch (error) {
      return new NextResponse('Invalid credentials', {
        status: 401,
        headers: {
          'WWW-Authenticate': 'Basic realm="Secure Area"',
        },
      })
    }
  }

  return NextResponse.next()
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api/auth (NextAuth.js routes)
     * - api/health (Health check endpoint)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     */
    '/((?!api/auth|api/health|_next/static|_next/image|favicon.ico).*)',
  ],
}
