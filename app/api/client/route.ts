import { NextResponse } from "next/server"
import { createServiceClient } from "@/lib/supabase/server"
import bcrypt from "bcryptjs"
import jwt from "jsonwebtoken"
import { JWT_SECRET } from "@/lib/auth"
import { getClientIp, limitCredentialRoute } from "@/lib/rate-limit"


export async function POST(request: Request) {
  const { action, email, password, token } = await request.json()
  const tooMany = () => NextResponse.json({ error: 'Too many attempts. Try again in a few minutes.' }, { status: 429 })
  const ipRefusal = await limitCredentialRoute(
    [{ key: `client-portal:ip:${getClientIp(request)}`, max: 20, windowSeconds: 600 }],
    tooMany,
  )
  if (ipRefusal) return ipRefusal

  const service = await createServiceClient()

  // LOGIN
  if (action === 'login') {
    if (typeof email !== 'string' || typeof password !== 'string') {
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 })
    }
    // Per account as well, so changing address does not buy more guesses.
    const emailRefusal = await limitCredentialRoute(
      [{ key: `client-portal:email:${email.trim().toLowerCase()}`, max: 5, windowSeconds: 900 }],
      tooMany,
    )
    if (emailRefusal) return emailRefusal
    const { data: client } = await service.from('client_users').select('*').eq('email', email.toLowerCase()).single()
    if (!client) return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 })
    if (!client.password_hash) return NextResponse.json({ error: 'Please set your password via the invite link' }, { status: 401 })
    const valid = await bcrypt.compare(password, client.password_hash)
    if (!valid) return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 })
    await service.from('client_users').update({ last_login_at: new Date().toISOString() }).eq('id', client.id)
    const jwtToken = jwt.sign({ clientId: client.id, jobId: client.job_id, companyId: client.company_id, type: 'client' }, JWT_SECRET, { expiresIn: '7d' })
    return NextResponse.json({ token: jwtToken, name: client.name, jobId: client.job_id })
  }

  // SET PASSWORD FROM INVITE
  if (action === 'set_password') {
    const { data: client } = await service.from('client_users').select('*').eq('invite_token', token).single()
    if (!client) return NextResponse.json({ error: 'Invalid or expired invite link' }, { status: 400 })
    const hash = await bcrypt.hash(password, 10)
    await service.from('client_users').update({ password_hash: hash, invite_token: null }).eq('id', client.id)
    const jwtToken = jwt.sign({ clientId: client.id, jobId: client.job_id, companyId: client.company_id, type: 'client' }, JWT_SECRET, { expiresIn: '7d' })
    return NextResponse.json({ token: jwtToken, name: client.name, jobId: client.job_id })
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 })
}