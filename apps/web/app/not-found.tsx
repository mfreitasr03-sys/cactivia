import { BrandMark } from '../components/ui/brand';
import { buttonClasses } from '../components/ui/button';

export default function NotFound() {
  return (
    <main className="flex min-h-dvh flex-col items-start justify-center gap-4 px-6 sm:mx-auto sm:max-w-md">
      <BrandMark className="h-8 w-20 text-petroleo" />
      <h1 className="text-[1.8rem] font-bold">Página não encontrada</h1>
      <p className="text-tinta-suave">
        O endereço não existe ou você não tem acesso a esta organização.
      </p>
      {/* Recarga total de propósito: recuperação sai de qualquer estado quebrado. */}
      <a href="/" className={buttonClasses('secundario')}>
        Ir para o início
      </a>
    </main>
  );
}
