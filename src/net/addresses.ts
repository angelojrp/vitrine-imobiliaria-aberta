import { BlockList, isIP } from "node:net";

/**
 * Endereços que a vitrine nunca acessa ao falar com um site (ADR-001, item 6):
 * privados, loopback, link-local, CGNAT, multicast, reservados, documentação, ULA e
 * IPv4 mapeado ou embutido em IPv6.
 */
const IPV4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8], // "esta rede"
  ["10.0.0.0", 8], // privado
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local (inclui metadados de nuvem)
  ["172.16.0.0", 12], // privado
  ["192.0.0.0", 24], // atribuições do IETF
  ["192.0.2.0", 24], // documentação (TEST-NET-1)
  ["192.88.99.0", 24], // relay 6to4
  ["192.168.0.0", 16], // privado
  ["198.18.0.0", 15], // testes de desempenho
  ["198.51.100.0", 24], // documentação (TEST-NET-2)
  ["203.0.113.0", 24], // documentação (TEST-NET-3)
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reservado e broadcast
];

const IPV6_BLOCKED: [string, number][] = [
  ["::", 128], // não especificado
  ["::1", 128], // loopback
  ["::ffff:0:0", 96], // IPv4 mapeado
  ["::", 96], // IPv4 compatível (obsoleto)
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48], // NAT64 local
  ["100::", 64], // descarte
  ["2001::", 23], // atribuições do IETF (inclui Teredo)
  ["2001:db8::", 32], // documentação
  ["2002::", 16], // 6to4 (pode embutir IPv4 privado)
  ["3fff::", 20], // documentação
  ["5f00::", 16], // SRv6
  ["fc00::", 7], // ULA
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (obsoleto)
  ["ff00::", 8], // multicast
];

// Uma lista por família: o BlockList do Node confere um IPv4 também contra as regras
// IPv6 (como ::ffff:a.b.c.d), e a regra ::ffff:0:0/96 bloquearia todo IPv4.
const blockedV4 = new BlockList();
for (const [network, prefix] of IPV4_BLOCKED) blockedV4.addSubnet(network, prefix, "ipv4");
const blockedV6 = new BlockList();
for (const [network, prefix] of IPV6_BLOCKED) blockedV6.addSubnet(network, prefix, "ipv6");

/** Tira os colchetes de um IPv6 literal de URL (`[::1]` → `::1`). */
export function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * true quando o endereço IP não pode ser acessado. Texto que não é IP também é
 * recusado: a vitrine só conecta num endereço já resolvido e conferido.
 */
export function isBlockedAddress(address: string): boolean {
  const ip = stripBrackets(address);
  const family = isIP(ip);
  if (family === 4) return blockedV4.check(ip, "ipv4");
  if (family === 6) return blockedV6.check(ip, "ipv6");
  return true;
}
