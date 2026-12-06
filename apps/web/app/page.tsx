import { RootResolver } from '../components/root-resolver';

// Resolução de destino no cliente (convite na aba → sessão → organizações).
export const dynamic = 'force-dynamic';

export default function Home() {
  return <RootResolver />;
}
