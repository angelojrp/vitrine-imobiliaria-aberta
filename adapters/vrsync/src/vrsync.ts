import { SaxesParser } from "saxes";

/**
 * Leitura do XML do VRSync: só o que o conversor usa. O parser não carrega DTD nem entidades
 * externas. Um XML malformado é erro da carga inteira, para um arquivo cortado pela metade não
 * parecer um catálogo menor.
 */

export interface VrsyncPrice {
  /** Número inteiro, como a especificação pede; null se não for. */
  value: number | null;
  period: string | null;
}

export interface VrsyncListing {
  id: string;
  title: string;
  transactionType: string;
  detailViewUrl: string;
  listDate: string;
  lastUpdateDate: string;
  propertyType: string;
  description: string;
  listPrice: VrsyncPrice | null;
  rentalPrice: VrsyncPrice | null;
  condoFee: VrsyncPrice | null;
  iptu: VrsyncPrice | null;
  livingArea: string;
  lotArea: string;
  bedrooms: string;
  bathrooms: string;
  suites: string;
  garage: string;
  yearBuilt: string;
  displayAddress: string;
  stateAbbreviation: string;
  city: string;
  neighborhood: string;
  address: string;
  latitude: string;
  longitude: string;
  images: { url: string; primary: boolean }[];
}

export interface VrsyncDocument {
  publishDate: string;
  listings: VrsyncListing[];
}

export class VrsyncError extends Error {
  override name = "VrsyncError";
}

/** Um elemento com o texto e os filhos, montado só dentro de `Header` e de cada `Listing`. */
interface Node {
  name: string;
  attributes: Record<string, string>;
  text: string;
  children: Node[];
}

const child = (node: Node | undefined, name: string) =>
  node?.children.find((item) => item.name === name);
const textOf = (node: Node | undefined, name: string) => child(node, name)?.text.trim() ?? "";

function priceOf(node: Node | undefined, name: string): VrsyncPrice | null {
  const found = child(node, name);
  if (!found) return null;
  const raw = found.text.trim();
  // Alguns CRMs mandam "560000.00"; milhar com ponto ("560.000") é ambíguo e é recusado.
  const value = /^\d{1,12}(\.\d{1,2})?$/.test(raw) ? Number(raw) : null;
  return { value, period: found.attributes.period?.trim() || null };
}

function toListing(node: Node): VrsyncListing {
  const details = child(node, "Details");
  const location = child(node, "Location");
  const state = child(location, "State");
  return {
    id: textOf(node, "ListingID"),
    title: textOf(node, "Title"),
    transactionType: textOf(node, "TransactionType"),
    detailViewUrl: textOf(node, "DetailViewUrl"),
    listDate: textOf(node, "ListDate"),
    lastUpdateDate: textOf(node, "LastUpdateDate"),
    propertyType: textOf(details, "PropertyType"),
    description: textOf(details, "Description"),
    listPrice: priceOf(details, "ListPrice"),
    rentalPrice: priceOf(details, "RentalPrice"),
    condoFee: priceOf(details, "PropertyAdministrationFee"),
    iptu: priceOf(details, "Iptu"),
    livingArea: textOf(details, "LivingArea"),
    lotArea: textOf(details, "LotArea"),
    bedrooms: textOf(details, "Bedrooms"),
    bathrooms: textOf(details, "Bathrooms"),
    suites: textOf(details, "Suites"),
    garage: textOf(details, "Garage"),
    yearBuilt: textOf(details, "YearBuilt"),
    displayAddress: location?.attributes.displayAddress?.trim() ?? "",
    stateAbbreviation: state?.attributes.abbreviation?.trim().toUpperCase() ?? "",
    city: textOf(location, "City"),
    neighborhood: textOf(location, "Neighborhood"),
    address: textOf(location, "Address"),
    latitude: textOf(location, "Latitude"),
    longitude: textOf(location, "Longitude"),
    images: (child(node, "Media")?.children ?? [])
      .filter((item) => item.name === "Item" && item.attributes.medium === "image")
      .map((item) => ({
        url: item.text.trim(),
        primary: item.attributes.primary === "true",
      })),
  };
}

const localName = (name: string) => name.slice(name.indexOf(":") + 1);

export function parseVrsync(xml: string): VrsyncDocument {
  const parser = new SaxesParser();
  const path: string[] = [];
  const open: Node[] = [];
  const listings: VrsyncListing[] = [];
  let publishDate = "";
  let root = "";

  parser.on("error", (err) => {
    // A mensagem do parser traz a posição, e não o conteúdo.
    throw new VrsyncError(`XML malformado: ${err.message}`);
  });
  parser.on("opentag", (tag) => {
    const name = localName(tag.name);
    if (path.length === 0) root = name;
    const parent = open.at(-1);
    const capture = parent !== undefined || name === "Listing" || name === "Header";
    path.push(name);
    if (!capture) return;
    const node: Node = {
      name,
      attributes: tag.attributes as Record<string, string>,
      text: "",
      children: [],
    };
    parent?.children.push(node);
    open.push(node);
  });
  const addText = (text: string) => {
    const current = open.at(-1);
    if (current) current.text += text;
  };
  parser.on("text", addText);
  parser.on("cdata", addText);
  parser.on("closetag", () => {
    path.pop();
    const node = open.pop();
    if (!node || open.length > 0) return;
    if (node.name === "Listing") listings.push(toListing(node));
    else publishDate = textOf(node, "PublishDate");
  });

  parser.write(xml).close();
  if (root !== "ListingDataFeed") throw new VrsyncError("o arquivo não é um VRSync");
  return { publishDate, listings };
}
