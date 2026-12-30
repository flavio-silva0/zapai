import { createClient } from '@supabase/supabase-js';
import { apiFetch } from './api';

let authConfigPromise;
let clientPromise;

async function fetchAuthConfig() {
  return authConfigPromise ||= (async () => {
    const res = await apiFetch('/api/auth/config');
    const config = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(config.error || 'Falha ao carregar configuração de autenticação.');
    return {
      ...config,
      googleAuthEnabled: Boolean(config.googleAuthEnabled ?? config.googleEnabled ?? false),
    };
  })().catch(error => {
    authConfigPromise = null;
    throw error;
  });
}

export async function getAuthClientConfig() {
  try {
    return await fetchAuthConfig();
  } catch {
    return { googleAuthEnabled: false };
  }
}

export function registrationClient() {
  return clientPromise ||= (async () => {
    const config = await fetchAuthConfig();
    if (!config.url || !config.key) {
      throw new Error('Configuração de autenticação indisponível no momento.');
    }
    return {
      client: createClient(config.url, config.key, {
        auth: {
          storage: sessionStorage,
          persistSession: true,
          autoRefreshToken: false,
          detectSessionInUrl: true,
          flowType: 'implicit',
        },
      }),
      redirectTo: config.redirectTo,
      googleEnabled: config.googleAuthEnabled,
      googleAuthEnabled: config.googleAuthEnabled,
    };
  })().catch(error => {
    clientPromise = null;
    throw error;
  });
}

export async function googleSignIn() {
  const { client, redirectTo, googleAuthEnabled } = await registrationClient();
  if (!googleAuthEnabled) {
    throw new Error('O acesso com Google ainda não está disponível. Use seu e-mail para criar a conta ou entrar.');
  }
  const { error } = await client.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo, queryParams: { prompt: 'select_account' } },
  });
  if (error) throw new Error('Não foi possível entrar com Google. Tente novamente.');
}
