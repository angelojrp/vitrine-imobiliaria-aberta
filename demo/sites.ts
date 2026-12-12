/**
 * O que é fixo na demonstração (#108): endereços, a conta do operador e as três
 * imobiliárias fictícias, com os imóveis de cada uma. Os imóveis e as fotos vêm do pacote
 * demo/ da Imobiliária Aberta; aqui só se decide quem anuncia o quê.
 */

/** Único endereço da vitrine na demonstração: os links e as fotos apontam para ele. */
export const VITRINE_URL = "http://localhost:3000";

/** Conta do operador, criada só nesta imagem, sem senha conhecida. */
export const OPERATOR_ID = "0d3e0000-0000-4000-8000-0000000000aa";

/** Entrada do painel do operador sem senha (operator.ts). */
export const OPERATOR_PATH = "/demonstracao/operador";

/** Conta do dono em toda instalação com DEMO_MODE (src/demo/profiles.ts da Imobiliária Aberta). */
export const SITE_OWNER_ID = "0d3e0000-0000-4000-8000-000000000001";

/** Município e textos do pacote original, trocados nas outras imobiliárias. */
export const PACKAGE_NAME = "Imobiliária Exemplo";
export const PACKAGE_CITY = { name: "Cidade Exemplo", code: 5999999 };

/**
 * Exemplos que o movimento fictício do painel (contatos, visitas, proprietários e números)
 * cita pelo identificador. Os quatro primeiros recebem proprietário e precisam de imóveis
 * diferentes; `garden` e `compacto` falam de aluguel.
 */
export const SAMPLE_SLOTS = [
  "casaQuintal",
  "garden",
  "cobertura",
  "chacara",
  "apartamento2",
  "compacto",
  "condominio",
  "galpao",
] as const;
export type SampleSlot = (typeof SAMPLE_SLOTS)[number];

/** Começo do identificador do imóvel no pacote e a finalidade da oferta. */
export type SampleOffer = readonly [property: string, purpose: "sale" | "rent"];

export interface DemoSite {
  /** Porta, banco, pasta das fotos e prefixo dos cookies saem deste número. */
  number: 1 | 2 | 3;
  city: { name: string; code: number };
  /** Identidade gravada no pacote (data.json, site). */
  identity: {
    name: string;
    tagline: string;
    color: string;
    activeSince: number;
    creci: string;
    whatsapp: string;
    email: string;
  };
  /** Imóveis, pelo começo do identificador no pacote. */
  properties: readonly string[];
  /** Ofertas do movimento fictício; null quando os imóveis citados no pacote são desta. */
  sample: Readonly<Record<SampleSlot, SampleOffer>> | null;
}

export const SITES: readonly DemoSite[] = [
  {
    number: 1,
    city: PACKAGE_CITY,
    identity: {
      name: PACKAGE_NAME,
      tagline: "Seu próximo endereço em Cidade Exemplo",
      color: "#1f6b4f",
      activeSince: 2015,
      creci: "00000-J",
      whatsapp: "5523900000000",
      email: "contato@imobiliaria-exemplo.test",
    },
    properties: [
      "57d72c79",
      "48024640",
      "94e17e6e",
      "a726fd66",
      "8b816f29",
      "40579835",
      "742d5bcb",
      "96fde1ff",
    ],
    sample: null,
  },
  {
    number: 2,
    city: { name: "Porto Modelo", code: 5999998 },
    identity: {
      name: "Litoral Modelo Imóveis",
      tagline: "Casas e salas perto do mar em Porto Modelo",
      color: "#1d4e89",
      activeSince: 2019,
      creci: "00010-J",
      whatsapp: "5523900000010",
      email: "contato@litoral-modelo.test",
    },
    properties: ["b361474f", "72217301", "b4b98f0f", "ec56806a"],
    sample: {
      casaQuintal: ["72217301", "sale"],
      garden: ["b4b98f0f", "rent"],
      cobertura: ["b361474f", "sale"],
      chacara: ["ec56806a", "sale"],
      apartamento2: ["72217301", "sale"],
      compacto: ["b4b98f0f", "rent"],
      condominio: ["b361474f", "sale"],
      galpao: ["b4b98f0f", "sale"],
    },
  },
  {
    number: 3,
    city: { name: "Vila Fictícia", code: 5999997 },
    identity: {
      name: "Serra Fictícia Imóveis",
      tagline: "Sítios, casas e terrenos em Vila Fictícia",
      color: "#7f1d3a",
      activeSince: 2022,
      creci: "00020-J",
      whatsapp: "5523900000020",
      email: "contato@serra-ficticia.test",
    },
    properties: ["fb2d297a", "481f683c", "8507ddea", "dd4ef040"],
    sample: {
      casaQuintal: ["481f683c", "sale"],
      garden: ["8507ddea", "rent"],
      cobertura: ["dd4ef040", "sale"],
      chacara: ["fb2d297a", "sale"],
      apartamento2: ["481f683c", "sale"],
      compacto: ["8507ddea", "rent"],
      condominio: ["fb2d297a", "sale"],
      galpao: ["8507ddea", "rent"],
    },
  },
];

export const siteUrl = (site: DemoSite) => `http://localhost:${3000 + site.number}`;
