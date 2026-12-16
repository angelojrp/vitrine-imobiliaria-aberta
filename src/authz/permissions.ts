import type { Role } from "../db/schema.js";

/**
 * Mapa de papéis e permissões do painel (ADR-002, item 3, com as permissões `sites:*`
 * revistas pelo ADR-008, item 8, `terms:manage`, do ADR-012, `cities:manage`, do ADR-013,
 * `api_keys:manage`, do ADR-014, e `sites:adapters`, do ADR-017). É o único lugar onde o
 * mapa existe: papel ou permissão nova é mudança revisada em PR, com ADR.
 */

export const PERMISSIONS = [
  "sites:read",
  "sites:approve",
  "sites:suspend",
  "sites:read_now",
  "sites:end",
  "sites:delete",
  "sites:adapters",
  "accounts:manage",
  "audit:read",
  "terms:manage",
  "cities:manage",
  "api_keys:manage",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const OPERATOR: readonly Permission[] = [
  "sites:read",
  "sites:approve",
  "sites:suspend",
  "sites:read_now",
  "sites:end",
  "cities:manage",
];

export const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  operator: new Set(OPERATOR),
  admin: new Set<Permission>([
    ...OPERATOR,
    "sites:delete",
    "sites:adapters",
    "accounts:manage",
    "audit:read",
    "terms:manage",
    "api_keys:manage",
  ]),
};

/** Rótulo do papel na tela; o identificador fica em inglês no código e no banco. */
export const ROLE_LABELS: Readonly<Record<Role, string>> = {
  admin: "Administrador",
  operator: "Operador",
};

export function isPermission(value: unknown): value is Permission {
  return typeof value === "string" && (PERMISSIONS as readonly string[]).includes(value);
}

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.has(permission) ?? false;
}
