/**
 * Categorias visuais da mistura v2 (status e ações): cada uma com
 * superfície pastel + texto próprios nos dois temas (tokens
 * --color-cat-* em globals.css). Status nunca é comunicado só por
 * cor: o chip junta cor + ícone + texto (components/ui/category-chip).
 */
export type Category = 'alta' | 'pronto' | 'recente' | 'aguardando' | 'erro';
