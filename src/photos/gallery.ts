import { type SQL, sql } from "drizzle-orm";
import { offerPhotos, offers, type PhotoFile } from "../db/schema.js";

/**
 * Leitura das fotos copiadas para as páginas públicas (ADR-011, item 8): a subconsulta que
 * acompanha cada oferta. Só entram as copiadas; os endereços do site do corretor não saem
 * do banco.
 */

/** Uma foto copiada, como a subconsulta a entrega. */
export interface CopiedPhoto {
  id: string;
  position: number;
  files: PhotoFile[];
}

/**
 * Coluna com as fotos copiadas da oferta, na ordem da galeria; null sem nenhuma. A consulta
 * de fora precisa partir de `offers`.
 */
export function copiedPhotosColumn() {
  return sql<CopiedPhoto[] | null>`(
    select jsonb_agg(
      jsonb_build_object('id', p.id, 'position', p.position, 'files', p.files)
      order by p.position, p.id)
    from ${offerPhotos} p
    where p.offer_id = ${offers}.id and p.status = 'copied')`.mapWith(
    (value: unknown): CopiedPhoto[] | null =>
      typeof value === "string"
        ? (JSON.parse(value) as CopiedPhoto[])
        : (value as CopiedPhoto[] | null),
  );
}

/** A oferta tem ao menos uma foto copiada. */
export function hasCopiedPhoto(): SQL {
  return sql`exists (
    select 1 from ${offerPhotos} p where p.offer_id = ${offers}.id and p.status = 'copied')`;
}
