import { createClient } from '@supabase/supabase-js'

const PLACEHOLDER_SUPABASE_URL = 'https://placeholder.supabase.co'
const PLACEHOLDER_SUPABASE_KEY = 'placeholder-anon-key'

function getSupabaseEnv() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY

  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error('Supabase environment variables are required')
  }

  return { supabaseUrl, supabaseAnonKey }
}

// 클라이언트 번들/정적 빌드에서 import 시점에 env 누락으로 빌드가 깨지지 않도록 한다.
// 실제 서버 API 요청은 createServiceClient()에서 env를 엄격히 검증한다.
export const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL || PLACEHOLDER_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || PLACEHOLDER_SUPABASE_KEY
)

// 서버 사이드용 (API Routes에서 사용)
export function createServiceClient() {
  const { supabaseUrl, supabaseAnonKey } = getSupabaseEnv()
  return createClient(
    supabaseUrl,
    process.env.SUPABASE_SERVICE_KEY || supabaseAnonKey
  )
}
