import type { ProjectStackReport } from "../types/studio";

export interface KnowledgeCard {
  id: string;
  title: string;
  bullets: string[];
}

export interface LocalDocEntry {
  id: string;
  topic: string;
  frameworks: string[];
  tags: string[];
  summary: string;
  recipe: string;
}

const LOCAL_WEB_DOCS_CORPUS: LocalDocEntry[] = [
  {
    id: "react-19-use-action-state",
    topic: "React 19 useActionState and Form Actions",
    frameworks: ["react", "react-19"],
    tags: ["useActionState", "form", "action", "pending", "mutation", "react 19"],
    summary:
      "Manage async form submissions, pending states, and returned validation errors natively without manual loading useState boilerplate.",
    recipe:
      "const [state, formAction, isPending] = useActionState(async (prevState, formData) => { ... }, initialState); Pass formAction directly to <form action={formAction}> and disable submit buttons using isPending or useFormStatus().",
  },
  {
    id: "react-19-use-optimistic",
    topic: "React 19 useOptimistic",
    frameworks: ["react", "react-19"],
    tags: ["useOptimistic", "optimistic", "ui", "transition", "react 19"],
    summary:
      "Show immediate optimistic UI state while an async Action or transition is in flight, automatically reverting if the action fails.",
    recipe:
      "const [optimisticItems, addOptimistic] = useOptimistic(items, (current, nextItem) => [...current, nextItem]); Call addOptimistic(draft) inside a form action or startTransition before awaiting the server mutation.",
  },
  {
    id: "react-19-use-api-suspense",
    topic: "React 19 use() API, Suspense, and Error Boundaries",
    frameworks: ["react", "react-19"],
    tags: ["use()", "use", "suspense", "error boundary", "promise", "context"],
    summary:
      "Read Promises and Context inside render with use(), including conditionally after early returns, paired with Suspense and ErrorBoundary fallbacks.",
    recipe:
      "Pass a cached or server-created Promise into a child component and call const data = use(dataPromise); Wrap the consumer in <ErrorBoundary> and <Suspense fallback={<Skeleton />}>. Never create a new Promise inside render on every pass.",
  },
  {
    id: "react-19-ref-prop-compiler",
    topic: "React 19 ref Prop and Compiler-Friendly Components",
    frameworks: ["react", "react-19"],
    tags: ["ref", "forwardRef", "react compiler", "useMemo", "useCallback", "hooks"],
    summary:
      "Function components accept ref directly as a regular prop in React 19, removing the need for forwardRef wrappers and premature memoization.",
    recipe:
      "Type props as { ref?: React.Ref<HTMLInputElement>; ... } and pass ref={ref} directly to the DOM element. Keep render pure, obey Rules of Hooks, and avoid wrapping simple expressions in useMemo/useCallback unless profiling proves a bottleneck.",
  },
  {
    id: "nextjs-async-request-apis",
    topic: "Next.js 15/16 Async params, searchParams, cookies, and headers",
    frameworks: ["next", "nextjs", "react"],
    tags: ["params", "searchParams", "cookies", "headers", "async", "app router", "nextjs"],
    summary:
      "In Next.js 15+, dynamic route params, searchParams, cookies(), and headers() are asynchronous and must be awaited.",
    recipe:
      "In page.tsx/layout.tsx: export default async function Page({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ q?: string }> }) { const { id } = await params; const { q } = await searchParams; } Similarly call const cookieStore = await cookies(); and const hdrs = await headers();.",
  },
  {
    id: "nextjs-rsc-client-boundaries",
    topic: "Next.js Server Components vs 'use client' Leaf Boundaries",
    frameworks: ["next", "nextjs", "react"],
    tags: ["server components", "rsc", "use client", "hydration", "bundle"],
    summary:
      "Default to React Server Components for data fetching and layout, pushing 'use client' down to small interactive leaf components.",
    recipe:
      "Fetch data in async Server Components and pass plain serializable props to leaf client components marked with 'use client'. Never import server-only secrets/DB clients into 'use client' modules, and compose Server Components inside Client wrappers via children props.",
  },
  {
    id: "nextjs-server-actions-validation",
    topic: "Next.js Server Actions with Validation and Revalidation",
    frameworks: ["next", "nextjs", "react"],
    tags: ["server actions", "use server", "zod", "revalidatePath", "revalidateTag", "mutation"],
    summary:
      "Validate every Server Action payload at the boundary, enforce authorization, and refresh cached views with revalidatePath or revalidateTag.",
    recipe:
      "In a 'use server' module, verify session auth first, parse FormData or input with Zod safeParse, persist changes, and call revalidatePath('/items') or revalidateTag('items') before returning structured { ok, errors } state.",
  },
  {
    id: "nextjs-route-handlers-boundaries",
    topic: "Next.js Route Handlers, loading.tsx, and error.tsx",
    frameworks: ["next", "nextjs"],
    tags: ["route.ts", "api", "loading.tsx", "error.tsx", "not-found", "streaming"],
    summary:
      "Expose typed HTTP endpoints with app/api/.../route.ts and handle route-level streaming and failure states via loading.tsx and client error.tsx.",
    recipe:
      "Export async function GET(request: Request, context: { params: Promise<{ id: string }> }) returning NextResponse.json(...). Add loading.tsx for instant route streaming and 'use client' error.tsx accepting { error, reset }.",
  },
  {
    id: "nextjs-caching-semantics",
    topic: "Next.js 15+ Caching and Revalidation Defaults",
    frameworks: ["next", "nextjs"],
    tags: ["fetch", "cache", "force-cache", "no-store", "revalidate", "dynamic"],
    summary:
      "GET Route Handlers and fetch() calls are uncached by default in Next.js 15+, requiring opt-in caching when static or time-based reuse is desired.",
    recipe:
      "Use fetch(url, { cache: 'force-cache', next: { revalidate: 3600, tags: ['catalog'] } }) for shared cacheable responses, or export const revalidate = 60 at the segment level when static regeneration is intended.",
  },
  {
    id: "nextjs-metadata-fonts-images",
    topic: "Next.js Metadata, next/font, and next/image",
    frameworks: ["next", "nextjs"],
    tags: ["metadata", "generateMetadata", "next/font", "next/image", "next/link", "seo"],
    summary:
      "Use static metadata or async generateMetadata, self-hosted next/font, and next/image for zero-CLS typography and responsive media.",
    recipe:
      "Import fonts from next/font/google in app/layout.tsx and attach font.variable to <html>. Use <Image src={...} alt={...} width={...} height={...} /> (or fill inside a relative sized box) and <Link href={...}> for client navigation.",
  },
  {
    id: "nextjs-middleware-proxy",
    topic: "Next.js Middleware and Auth Route Guards",
    frameworks: ["next", "nextjs"],
    tags: ["middleware", "proxy", "auth", "redirect", "matcher", "cookies"],
    summary:
      "Keep middleware lightweight for redirects, headers, and cookie-presence checks while performing full session/DB verification in Server Components and Actions.",
    recipe:
      "Export function middleware(request: NextRequest) with a focused export const config = { matcher: ['/dashboard/:path*'] }. Perform optimistic cookie checks in middleware, then validate the session token securely on the server.",
  },
  {
    id: "tailwind-v4-css-first-theme",
    topic: "Tailwind CSS v4 CSS-First Setup and @theme Tokens",
    frameworks: ["tailwind", "tailwindcss", "css"],
    tags: ["@import tailwindcss", "@theme", "tokens", "css variables", "v4", "tailwind v4"],
    summary:
      "Tailwind v4 replaces tailwind.config.js with CSS-first configuration using @import 'tailwindcss' and @theme design tokens.",
    recipe:
      "In your main stylesheet: @import 'tailwindcss'; @theme { --color-brand: oklch(0.62 0.18 255); --font-sans: 'Inter', sans-serif; --radius-card: 0.75rem; }. Every @theme variable automatically generates utility classes like bg-brand and rounded-card.",
  },
  {
    id: "tailwind-v4-variants-container-queries",
    topic: "Tailwind CSS v4 Dark Mode (@custom-variant) and Container Queries",
    frameworks: ["tailwind", "tailwindcss", "css"],
    tags: ["@custom-variant", "dark mode", "@container", "container query", "animations"],
    summary:
      "Define class-based dark mode with @custom-variant and build component-responsive layouts using built-in @container queries.",
    recipe:
      "For class-driven dark mode add @custom-variant dark (&:where(.dark, .dark *));. For responsive cards regardless of viewport width, mark the wrapper with @container and style children with @md:grid-cols-2 @lg:gap-6.",
  },
  {
    id: "shadcn-setup-components-json",
    topic: "shadcn/ui Project Structure, components.json, and CLI",
    frameworks: ["shadcn", "shadcn/ui", "react", "tailwind"],
    tags: ["components.json", "npx shadcn@latest add", "aliases", "cn", "clsx", "tailwind-merge"],
    summary:
      "Respect the workspace components.json aliases, RSC flag, and icon library, installing missing primitives via the shadcn CLI instead of hand-rolling duplicates.",
    recipe:
      "Check installed components in the configured ui directory first. Run npx shadcn@latest add dialog button to add missing primitives, and merge conditional classes via cn(...) from the configured utilsAlias.",
  },
  {
    id: "shadcn-dialog-sheet-drawer",
    topic: "shadcn/ui Dialog, Sheet, and Drawer Accessibility",
    frameworks: ["shadcn", "shadcn/ui", "react"],
    tags: ["dialog", "sheet", "drawer", "modal", "radix", "base ui", "a11y"],
    summary:
      "Use shadcn Dialog/Sheet/Drawer primitives with proper Title and Description elements for focus trapping, Escape handling, and screen-reader announcements.",
    recipe:
      "Always include <DialogHeader><DialogTitle>...</DialogTitle><DialogDescription>...</DialogDescription></DialogHeader> inside <DialogContent>. Control open state with open/onOpenChange when closing programmatically after async form submit.",
  },
  {
    id: "shadcn-forms-rhf-zod",
    topic: "shadcn/ui Forms with React Hook Form and Zod",
    frameworks: ["shadcn", "shadcn/ui", "react"],
    tags: ["form", "react-hook-form", "zod", "validation", "FormField", "FormMessage"],
    summary:
      "Pair shadcn Form primitives with React Hook Form and zodResolver for accessible labels, aria-invalid attributes, and inline field errors.",
    recipe:
      "Define a z.object schema, pass resolver: zodResolver(schema) to useForm, wrap inputs in <FormField><FormItem><FormLabel /><FormControl><Input /></FormControl><FormMessage /></FormItem></FormField>, and disable submit during formState.isSubmitting.",
  },
  {
    id: "shadcn-data-table-theming",
    topic: "shadcn/ui Data Table, Sidebar, and Semantic Color Tokens",
    frameworks: ["shadcn", "shadcn/ui", "react", "tailwind"],
    tags: [
      "data-table",
      "tanstack",
      "sidebar",
      "semantic tokens",
      "bg-background",
      "text-foreground",
    ],
    summary:
      "Use semantic theme tokens so light/dark modes stay consistent, and build sortable/filterable tables on @tanstack/react-table with shadcn Table primitives.",
    recipe:
      "Prefer bg-background, text-foreground, bg-card, text-muted-foreground, border-border, and bg-primary over raw zinc/gray hex values. Compose DataTable with useReactTable, getCoreRowModel, getSortedRowModel, and getFilteredRowModel.",
  },
  {
    id: "vue-3-nuxt-composition",
    topic: "Vue 3 Composition API and Nuxt Data Fetching",
    frameworks: ["vue", "nuxt"],
    tags: ["script setup", "ref", "computed", "defineProps", "defineEmits", "useFetch", "nuxt"],
    summary:
      "Use <script setup lang='ts'> with typed defineProps/defineEmits in Vue 3, and useFetch/useAsyncData for SSR-safe fetching in Nuxt.",
    recipe:
      "Write <script setup lang='ts'> const props = defineProps<{ title: string }>(); const emit = defineEmits<{ save: [id: string] }>(); const count = ref(0); const doubled = computed(() => count.value * 2); </script>. In Nuxt use const { data, pending, error } = await useFetch('/api/items').",
  },
  {
    id: "svelte-5-runes-sveltekit",
    topic: "Svelte 5 Runes and SvelteKit Load/Form Actions",
    frameworks: ["svelte", "sveltekit"],
    tags: ["runes", "$state", "$derived", "$effect", "$props", "snippet", "sveltekit"],
    summary:
      "Author Svelte 5 components with explicit runes ($state, $derived, $effect, $props) and snippets rather than legacy export let or $: reactive blocks.",
    recipe:
      "In <script lang='ts'>: let { items }: { items: string[] } = $props(); let query = $state(''); const filtered = $derived(items.filter((i) => i.includes(query))); Use {#snippet row(item)}...{/snippet} and {@render row(item)}.",
  },
  {
    id: "astro-islands-collections",
    topic: "Astro Islands Architecture and Content Collections",
    frameworks: ["astro"],
    tags: ["astro", "islands", "client:visible", "client:load", "content collections", "zod"],
    summary:
      "Ship zero client JavaScript by default in .astro templates, hydrating interactive islands selectively with client:* directives.",
    recipe:
      "Render static UI in .astro components and mount interactive React/Vue/Svelte islands with <FilterBar client:load /> or <ChartWidget client:visible />. Define typed schemas in src/content.config.ts using defineCollection and z.",
  },
  {
    id: "modern-html-css-a11y",
    topic: "Modern HTML Dialog, Popover API, and Accessibility",
    frameworks: ["html", "css", "typescript", "javascript", "react", "vue", "svelte"],
    tags: ["dialog", "popover", "accessibility", "a11y", "focus-visible", "semantic html", "aria"],
    summary:
      "Prefer native browser primitives (<dialog>, popover, <button>) and visible keyboard focus indicators over custom div-based overlays.",
    recipe:
      "Use <button type='button'> for actions, <a href> for navigation, native <dialog> via dialogRef.current?.showModal(), and popover='auto' with popovertarget for lightweight menus. Preserve :focus-visible outlines and 4.5:1 text contrast.",
  },
  {
    id: "web-testing-vitest-playwright",
    topic: "Web Unit and E2E Testing with Vitest and Playwright",
    frameworks: ["vitest", "playwright", "react", "next", "vue", "svelte", "typescript"],
    tags: ["vitest", "playwright", "testing-library", "getByRole", "e2e", "unit test"],
    summary:
      "Query elements by accessible role and label, exercise real user interactions, and isolate network boundaries in Vitest and Playwright.",
    recipe:
      "In Vitest + Testing Library, use screen.getByRole('button', { name: /save/i }) with await userEvent.setup().click(...). In Playwright, prefer page.getByRole(...) and await expect(locator).toBeVisible() instead of brittle CSS selectors or fixed timeouts.",
  },
];

export function parseMajorVersion(raw: string | undefined): number | null {
  if (!raw) {
    return null;
  }
  const match = raw.trim().match(/(\d+)/);
  if (!match) {
    return null;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function getFrameworkVersion(stack: ProjectStackReport, candidates: string[]): number | null {
  const entries = Object.entries(stack.frameworkVersions ?? {});
  for (const candidate of candidates) {
    const normalizedCandidate = candidate.toLowerCase();
    for (const [key, version] of entries) {
      if (key.toLowerCase() === normalizedCandidate) {
        const major = parseMajorVersion(version);
        if (major !== null) {
          return major;
        }
      }
    }
  }

  for (const label of [...stack.frameworks, ...stack.stylingAndUi]) {
    const normalized = label.toLowerCase();
    for (const candidate of candidates) {
      if (normalized.includes(candidate.toLowerCase())) {
        const major = parseMajorVersion(label);
        if (major !== null) {
          return major;
        }
      }
    }
  }

  return null;
}

function hasSignal(stack: ProjectStackReport, keywords: string[]): boolean {
  const haystack = [
    ...stack.languages,
    ...stack.frameworks,
    ...stack.stylingAndUi,
    ...Object.keys(stack.frameworkVersions ?? {}),
  ].map((item) => item.toLowerCase());

  return keywords.some((keyword) => {
    const target = keyword.toLowerCase();
    return haystack.some((item) => item === target || item.includes(target));
  });
}

function isWebOrTsWorkspace(stack: ProjectStackReport): boolean {
  if (stack.shadcnConfig !== null || stack.tailwindVersion !== null || stack.nextRouter !== null) {
    return true;
  }
  return hasSignal(stack, [
    "typescript",
    "javascript",
    "html",
    "css",
    "react",
    "next",
    "vue",
    "nuxt",
    "svelte",
    "astro",
    "tailwind",
    "shadcn",
    "vite",
    "remix",
    "solid",
    "angular",
  ]);
}

export function selectKnowledgeCards(stack: ProjectStackReport | null): KnowledgeCard[] {
  if (!stack || !isWebOrTsWorkspace(stack)) {
    return [];
  }

  const cards: KnowledgeCard[] = [];

  if (hasSignal(stack, ["react"])) {
    const reactMajor = getFrameworkVersion(stack, ["react"]);
    if (reactMajor !== null && reactMajor < 19) {
      cards.push({
        id: "react-18",
        title: "React 18 Standards",
        bullets: [
          "Use React.forwardRef when forwarding refs to DOM nodes in React 18.",
          "Obey Rules of Hooks strictly (top-level only, exhaustive effect dependencies, cleanups for subscriptions).",
          "Use useTransition/useDeferredValue for non-urgent updates and keep render pure without side effects.",
        ],
      });
    } else {
      cards.push({
        id: "react-19",
        title: "React 19 Standards",
        bullets: [
          "Pass ref as a regular prop in function components instead of wrapping with forwardRef.",
          "Use useActionState, useOptimistic, use(), and <form action={...}> for async form and mutation flows.",
          "Adopt a React Compiler mindset: keep render pure and avoid premature useMemo/useCallback unless profiling proves a gain.",
          "Follow Rules of Hooks strictly (no conditional hook calls, clean effect boundaries).",
        ],
      });
    }
  }

  if (hasSignal(stack, ["next"])) {
    if (stack.nextRouter === "pages") {
      cards.push({
        id: "nextjs-pages",
        title: "Next.js Pages Router Standards",
        bullets: [
          "Use getServerSideProps/getStaticProps for server data loading and pages/api/* for API routes.",
          "Use next/image, next/link, next/font, and next/head with proper _app/_document conventions.",
        ],
      });
    } else {
      cards.push({
        id: "nextjs-app-router",
        title: "Next.js 15/16 App Router Standards",
        bullets: [
          "Always await async request APIs: params, searchParams, cookies(), and headers().",
          "Default to Server Components; add 'use client' only at interactive leaf components.",
          "Validate Server Action inputs at the boundary (e.g. Zod) and call revalidatePath or revalidateTag after mutations.",
          "Use next/image, next/link, and next/font; remember fetch() is uncached by default in Next.js 15+ unless opted in.",
        ],
      });
    }
  }

  if (hasSignal(stack, ["tailwind"]) || stack.tailwindVersion !== null) {
    const twMajor =
      stack.tailwindVersion ?? getFrameworkVersion(stack, ["tailwindcss", "tailwind"]);
    if (twMajor === 3) {
      cards.push({
        id: "tailwind-v3",
        title: "Tailwind CSS v3 Standards",
        bullets: [
          "Extend theme tokens in tailwind.config.{js,ts} and keep content globs accurate.",
          "Use @tailwind base/components/utilities directives and darkMode: 'class' when toggled manually.",
        ],
      });
    } else {
      cards.push({
        id: "tailwind-v4",
        title: "Tailwind CSS v4 Standards",
        bullets: [
          "Use CSS-first configuration: @import 'tailwindcss' and @theme design tokens with CSS custom properties.",
          "Define custom variants with @custom-variant (e.g. dark mode) and use built-in @container queries.",
          "Never invent a v3 tailwind.config.js file in a Tailwind v4 repository.",
        ],
      });
    }
  }

  if (stack.shadcnConfig !== null || hasSignal(stack, ["shadcn"])) {
    const shadcn = stack.shadcnConfig;
    const configHints: string[] = [];
    if (shadcn?.uiAlias) {
      configHints.push(`uiAlias=${shadcn.uiAlias}`);
    }
    if (shadcn?.utilsAlias) {
      configHints.push(`utilsAlias=${shadcn.utilsAlias}`);
    }
    if (shadcn?.rsc !== null && shadcn?.rsc !== undefined) {
      configHints.push(`rsc=${String(shadcn.rsc)}`);
    }
    if (shadcn?.iconLibrary) {
      configHints.push(`iconLibrary=${shadcn.iconLibrary}`);
    }

    const installedSummary =
      shadcn && shadcn.installedComponents.length > 0
        ? `Reuse already-installed components before creating duplicates: ${shadcn.installedComponents.join(", ")}.`
        : "Reuse existing components in the project UI directory before creating duplicate primitives.";

    cards.push({
      id: "shadcn-ui",
      title: "shadcn/ui Standards",
      bullets: [
        configHints.length > 0
          ? `Honor workspace components.json settings (${configHints.join(", ")}).`
          : "Honor the workspace components.json aliases, RSC setting, and icon library.",
        installedSummary,
        "Compose classes with cn() (clsx + tailwind-merge) and semantic tokens (bg-background, text-foreground, text-muted-foreground, border-border, bg-primary).",
        "Keep Radix/Base UI accessibility intact and add missing primitives via npx shadcn@latest add <component>.",
      ],
    });
  }

  if (hasSignal(stack, ["vue", "nuxt"])) {
    cards.push({
      id: "vue-nuxt",
      title: "Vue 3 / Nuxt Standards",
      bullets: [
        "Prefer <script setup lang='ts'> with Composition API (ref, computed, watch) and typed defineProps/defineEmits.",
        "In Nuxt, use auto-imported composables, useFetch/useAsyncData for SSR-safe data loading, and server/api/ routes.",
      ],
    });
  }

  if (hasSignal(stack, ["svelte"])) {
    cards.push({
      id: "svelte-5",
      title: "Svelte 5 / SvelteKit Standards",
      bullets: [
        "Use Svelte 5 runes ($state, $derived, $effect, $props, $bindable) and snippets instead of legacy $: or export let.",
        "In SvelteKit, load server data in +page.server.ts and mutate state via form actions.",
      ],
    });
  }

  if (hasSignal(stack, ["astro"])) {
    cards.push({
      id: "astro",
      title: "Astro Standards",
      bullets: [
        "Keep .astro templates zero-JS by default and hydrate interactive islands only with explicit client:* directives (client:load, client:visible).",
        "Use typed Content Collections with Zod schemas for structured markdown/MDX content.",
      ],
    });
  }

  cards.push({
    id: "modern-web-ts",
    title: "Modern Web & TypeScript Standards",
    bullets: [
      "Use semantic HTML landmarks, native <button>/<a href> elements, and full keyboard focus/a11y support.",
      "Prefer native <dialog> (.showModal()) and Popover API before custom portal or overlay hacks.",
      "Write strict TypeScript without any; model variants with discriminated unions and narrow unknown inputs at boundaries.",
    ],
  });

  return cards;
}

function tokenizeQuery(text: string): string[] {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9@$_.+-]+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2);
  return Array.from(new Set(tokens));
}

function entryMatchesStack(entry: LocalDocEntry, stack: ProjectStackReport | null): boolean {
  if (!stack) {
    return false;
  }
  const stackLabels = [
    ...stack.languages,
    ...stack.frameworks,
    ...stack.stylingAndUi,
    ...stack.testRunners,
    ...Object.keys(stack.frameworkVersions ?? {}),
    stack.shadcnConfig ? "shadcn" : "",
    stack.tailwindVersion !== null ? "tailwind" : "",
  ]
    .filter(Boolean)
    .map((label) => label.toLowerCase());

  return entry.frameworks.some((fw) =>
    stackLabels.some(
      (label) => label.includes(fw.toLowerCase()) || fw.toLowerCase().includes(label),
    ),
  );
}

export function searchLocalWebDocs(
  query: string,
  stack: ProjectStackReport | null,
  limit = 4,
): LocalDocEntry[] {
  if (limit <= 0) {
    return [];
  }

  const normalizedQuery = query.trim().toLowerCase();
  const tokens = tokenizeQuery(query);

  if (tokens.length === 0 && normalizedQuery.length === 0) {
    const rankedEmpty = LOCAL_WEB_DOCS_CORPUS.map((entry, index) => ({
      entry,
      index,
      score: entryMatchesStack(entry, stack) ? 10 : 1,
    }));
    rankedEmpty.sort((a, b) => b.score - a.score || a.index - b.index);
    return rankedEmpty.slice(0, limit).map((item) => item.entry);
  }

  const scored = LOCAL_WEB_DOCS_CORPUS.map((entry, index) => {
    const idLower = entry.id.toLowerCase();
    const topicLower = entry.topic.toLowerCase();
    const tagsLower = entry.tags.map((tag) => tag.toLowerCase());
    const frameworksLower = entry.frameworks.map((fw) => fw.toLowerCase());
    const summaryLower = entry.summary.toLowerCase();
    const recipeLower = entry.recipe.toLowerCase();

    let keywordScore = 0;

    if (normalizedQuery.length >= 3) {
      if (topicLower.includes(normalizedQuery) || idLower.includes(normalizedQuery)) {
        keywordScore += 10;
      }
      if (tagsLower.some((tag) => tag === normalizedQuery || tag.includes(normalizedQuery))) {
        keywordScore += 8;
      }
      if (summaryLower.includes(normalizedQuery) || recipeLower.includes(normalizedQuery)) {
        keywordScore += 4;
      }
    }

    for (const token of tokens) {
      if (idLower.includes(token)) {
        keywordScore += 4;
      }
      if (topicLower.includes(token)) {
        keywordScore += 5;
      }
      if (tagsLower.some((tag) => tag === token)) {
        keywordScore += 7;
      } else if (tagsLower.some((tag) => tag.includes(token))) {
        keywordScore += 4;
      }
      if (frameworksLower.some((fw) => fw === token || fw.includes(token))) {
        keywordScore += 3;
      }
      if (summaryLower.includes(token)) {
        keywordScore += 2;
      }
      if (recipeLower.includes(token)) {
        keywordScore += 1.5;
      }
    }

    if (keywordScore === 0) {
      return { entry, index, score: 0 };
    }

    const stackBoost = entryMatchesStack(entry, stack) ? 2 : 0;
    return { entry, index, score: keywordScore + stackBoost };
  }).filter((item) => item.score > 0);

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, limit).map((item) => item.entry);
}

export function formatLocalWebDocsResults(entries: LocalDocEntry[]): string {
  if (entries.length === 0) {
    return "No matching local web documentation entries found.";
  }

  return entries
    .map(
      (entry, index) =>
        `[${index + 1}] ${entry.topic} (${entry.frameworks.join(", ")})\nSummary: ${entry.summary}\nRecipe: ${entry.recipe}`,
    )
    .join("\n\n");
}
