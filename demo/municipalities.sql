-- Municípios fictícios das imobiliárias de demonstração, com códigos que o IBGE não usa.
-- Só para o banco da imagem de demonstração e do piloto da busca por agentes: nunca numa
-- vitrine de verdade, nem em data/ibge/ ou numa migração.
-- Grave antes da primeira leitura dos sites: a oferta que não mudou não é resolvida de novo.
insert into states (code, abbr, name) values (59, 'EX', 'Estado Exemplo');
insert into municipalities (code, name, state, slug, name_key) values
  (5999999, 'Cidade Exemplo', 'EX', 'cidade-exemplo', 'cidade exemplo'),
  (5999998, 'Porto Modelo', 'EX', 'porto-modelo', 'porto modelo'),
  (5999997, 'Vila Fictícia', 'EX', 'vila-ficticia', 'vila ficticia');
