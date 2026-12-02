# Design system do projeto

A fonte única de estilos é `packages/ui-tokens/tokens.css`, usada pelo transmissor e pelo espectador.

- **Tema:** escuro por padrão, com alto contraste (texto `#e8ecf2` sobre `#0b0d10`).
- **Cores:**

  | Cor | Uso |
  |---|---|
  | Destaque azul `#4f8cff` | Ações principais |
  | Vermelho `#ff3b47` | Exclusivo para CAPTURANDO e Ao vivo |
  | Amarelo | Avisos |
  | Verde | Conectado e hardware |
  | Vermelho-claro | Erros |

- **Tipografia:** `system-ui`/Segoe UI, sem fontes externas. Mono (Cascadia/Consolas) para números e links.
- **Espaçamento:** base 4 px (`--sp-1…8`). Raios de 6, 10 e 14 px.
- **Ícones:**
  - Transmissor: Lucide (`lucide-react`), incluído no bundle.
  - Espectador: SVGs no estilo Lucide escritos inline, para não depender de rede (CSP `'self'`).
- **Acessibilidade:** `:focus-visible` com anel, controles por teclado (no espectador: F, M e S), `aria-live` nos estados e `prefers-reduced-motion` respeitado.
