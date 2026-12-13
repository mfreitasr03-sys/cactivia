'use client';

import { PageError } from '../../../components/app/page-error';

export default function Error({ reset }: { reset: () => void }) {
  return <PageError reset={reset} />;
}
