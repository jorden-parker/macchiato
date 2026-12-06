interface UnifiedDiffViewProps {
  diffText: string;
}

export function UnifiedDiffView({ diffText }: UnifiedDiffViewProps) {
  const lines = diffText.split("\n").map((line, position) => ({
    key: `${position}-${line.slice(0, 24)}`,
    line,
  }));

  return (
    <pre className="max-h-64 overflow-auto rounded-lg border border-amber-200/10 bg-[#0d0b0a] p-2.5 font-mono text-[11px] leading-relaxed">
      {lines.map(({ key, line }) => {
        const lineClass =
          line.startsWith("+") && !line.startsWith("+++")
            ? "bg-emerald-500/15 text-emerald-300"
            : line.startsWith("-") && !line.startsWith("---")
              ? "bg-rose-500/15 text-rose-300"
              : line.startsWith("@@")
                ? "text-amber-300/80"
                : "text-stone-400";

        return (
          <div key={key} className={`whitespace-pre-wrap px-1.5 ${lineClass}`}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}
