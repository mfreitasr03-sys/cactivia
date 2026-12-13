import { headers } from 'next/headers';
import { RootResolver } from '../components/root-resolver';
import { optionalSessionPage } from '../lib/auth/page';
import { getDb } from '../lib/db';
import { listMyOrganizations } from '../lib/organizations';
import { INVITE_KEY } from '../lib/ui/pending-invite';
import { resolveRootDestination } from '../lib/ui/root-destination';

export const dynamic = 'force-dynamic';

/**
 * Raiz "/": o destino é resolvido no SERVIDOR (sessão → organizações),
 * sem a cascata antiga no cliente (hidratar → consulta à API de sessão → navegar →
 * carregar a tela). O único fato que só o navegador conhece é o
 * convite pendente na aba (sessionStorage, nunca cookie/query/log):
 * um script inline com nonce o confere antes de qualquer hidratação
 * e, havendo convite válido, desvia para /convite — a mesma ordem de
 * antes. Sem JavaScript, o meta refresh leva ao destino do servidor
 * (o convite, que vive no navegador, não existe nesse caso).
 * Se a resolução falhar no servidor, cai no resolvedor do cliente,
 * que mostra erro com "tentar novamente".
 */
export default async function Home() {
  let destination: string | null = null;
  try {
    const user = await optionalSessionPage();
    if (!user) {
      destination = '/entrar';
    } else if (user.stepUpRequired) {
      destination = '/conta';
    } else {
      const organizations = await listMyOrganizations(getDb(), user.id);
      const decision = resolveRootDestination(false, {
        status: 200,
        body: { organizations },
      });
      destination = decision.kind === 'navigate' ? decision.to : null;
    }
  } catch {
    // Sem destino do servidor: o resolvedor do cliente mostra o erro.
  }
  if (!destination) return <RootResolver />;

  const nonce = (await headers()).get('x-nonce') ?? undefined;
  // Destino interno calculado no servidor (/entrar, /organizacoes ou
  // /o/<uuid>); JSON.stringify escapa qualquer aspa. A checagem do
  // convite repete a validação de readPendingInvite (forma + prazo)
  // sem importar código do cliente para o script inline.
  const script = `(function(){try{var raw=sessionStorage.getItem(${JSON.stringify(INVITE_KEY)});if(raw){var v=JSON.parse(raw);if(v&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v.o)&&/^[A-Za-z0-9_-]{32,200}$/.test(v.t)&&typeof v.expira==='number'&&v.expira>Date.now()){location.replace('/convite');return;}}}catch(e){}location.replace(${JSON.stringify(destination)});})();`;
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 px-6 text-center">
      <script nonce={nonce} dangerouslySetInnerHTML={{ __html: script }} />
      <noscript>
        <meta httpEquiv="refresh" content={`0;url=${destination}`} />
      </noscript>
      <p className="text-tinta-suave" aria-live="polite">
        Carregando…
      </p>
    </main>
  );
}
