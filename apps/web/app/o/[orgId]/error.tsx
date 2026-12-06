'use client';

import { Alert } from '../../../components/ui/alert';
import { Button } from '../../../components/ui/button';

export default function OrgError({ reset }: { reset: () => void }) {
  return (
    <div className="mx-auto max-w-xl space-y-4 px-5 py-10">
      <Alert tone="erro">Não foi possível carregar esta página.</Alert>
      <Button onClick={reset}>Tentar novamente</Button>
    </div>
  );
}
