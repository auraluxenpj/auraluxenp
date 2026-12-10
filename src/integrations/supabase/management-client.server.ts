// Server-only client for the separate Auraluxe Management Supabase project.
// Never import this module into browser code or *.functions.ts modules.
import { createClient } from '@supabase/supabase-js';

function createManagementFetch(apiKey: string): typeof fetch {
  return (input, init) => {
    const headers = new Headers(
      typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined,
    );
    if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    // Supabase publishable/secret keys are API keys, not JWT bearer tokens.
    if ((apiKey.startsWith('sb_publishable_') || apiKey.startsWith('sb_secret_'))
      && headers.get('Authorization') === `Bearer ${apiKey}`) {
      headers.delete('Authorization');
    }
    headers.set('apikey', apiKey);
    return fetch(input, { ...init, headers });
  };
}

function createManagementAdminClient() {
  const url = process.env['MANAGEMENT_SUPABASE_URL'];
  const key = process.env['MANAGEMENT_SUPABASE_SERVICE_ROLE_KEY'];
  if (!url || !key) {
    throw new Error('Auraluxe Management server connection is not configured');
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: createManagementFetch(key) },
  });
}

let instance: ReturnType<typeof createManagementAdminClient> | undefined;
export const managementAdmin = new Proxy({} as ReturnType<typeof createManagementAdminClient>, {
  get(_, prop, receiver) {
    if (!instance) instance = createManagementAdminClient();
    return Reflect.get(instance, prop, receiver);
  },
});
