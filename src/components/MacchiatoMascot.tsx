import type { MascotMood } from "../types/studio";

interface MacchiatoMascotProps {
  mood: MascotMood;
  size?: number;
  statusLabel?: string;
}

const MOOD_LABELS: Record<MascotMood, string> = {
  idle: "Ready to brew",
  brewing: "Thinking locally...",
  editing: "Crafting code...",
  testing: "Running checks...",
  happy: "Freshly brewed!",
  error: "Spilled a drop",
};

export function getMoodStatusLabel(mood: MascotMood): string {
  return MOOD_LABELS[mood];
}

export function MacchiatoMascot({
  mood,
  size = 36,
  statusLabel = MOOD_LABELS[mood],
}: MacchiatoMascotProps) {
  const isActive = mood === "brewing" || mood === "editing" || mood === "testing";

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={isActive ? "macchiato-bob shrink-0" : "shrink-0"}
      aria-label={`Macchiato mascot (${statusLabel})`}
    >
      <path
        d="M22 15C22 11 25 11 25 7"
        stroke="#F6C89F"
        strokeWidth="2.4"
        strokeLinecap="round"
        className={isActive ? "macchiato-steam" : "opacity-55"}
      />
      <path
        d="M32 14C32 10 35 10 35 6"
        stroke="#F59E0B"
        strokeWidth="2.4"
        strokeLinecap="round"
        className={isActive ? "macchiato-steam-delayed" : "opacity-45"}
      />
      <path
        d="M42 15C42 11 45 11 45 7"
        stroke="#F6C89F"
        strokeWidth="2.4"
        strokeLinecap="round"
        className={isActive ? "macchiato-steam" : "opacity-35"}
      />

      <path
        d="M48 28H52.5C56.09 28 59 30.91 59 34.5C59 38.09 56.09 41 52.5 41H47"
        stroke="#E8DCCB"
        strokeWidth="4"
        strokeLinecap="round"
      />

      <path
        d="M14 23H49L46.4 48.2C45.9 52.6 42.2 56 37.7 56H25.3C20.8 56 17.1 52.6 16.6 48.2L14 23Z"
        fill="#2A211C"
        stroke="#E8DCCB"
        strokeWidth="2.6"
        strokeLinejoin="round"
      />

      <ellipse cx="31.5" cy="23.5" rx="17" ry="4.5" fill="#F5DFC5" />
      <path
        d="M23 23.5C25.5 21.8 29 25.2 31.5 23.5C34 21.8 37.5 25.2 40 23.5"
        stroke="#B4692E"
        strokeWidth="2"
        strokeLinecap="round"
      />

      {mood === "error" ? (
        <>
          <path
            d="M23 36L27 40M27 36L23 40"
            stroke="#FB7185"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <path
            d="M36 36L40 40M40 36L36 40"
            stroke="#FB7185"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <path
            d="M27 47C29.5 44.5 33.5 44.5 36 47"
            stroke="#FB7185"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
        </>
      ) : mood === "happy" ? (
        <>
          <path
            d="M22.5 38C23.5 35.8 26.5 35.8 27.5 38"
            stroke="#FDE68A"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <path
            d="M35.5 38C36.5 35.8 39.5 35.8 40.5 38"
            stroke="#FDE68A"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <path
            d="M27.5 44.5C29.5 47 33.5 47 35.5 44.5"
            stroke="#FDE68A"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
        </>
      ) : (
        <>
          <circle cx="25" cy="38" r="2.6" fill="#FAF3EA" />
          <circle cx="38" cy="38" r="2.6" fill="#FAF3EA" />
          <circle cx="25.8" cy="37.2" r="0.9" fill="#2A211C" />
          <circle cx="38.8" cy="37.2" r="0.9" fill="#2A211C" />
          {isActive ? (
            <circle cx="31.5" cy="45" r="2.1" fill="#F59E0B" />
          ) : (
            <path
              d="M28 44.5C29.8 46.4 33.2 46.4 35 44.5"
              stroke="#FAF3EA"
              strokeWidth="2.1"
              strokeLinecap="round"
            />
          )}
        </>
      )}

      <circle cx="20.5" cy="42" r="2" fill="#F59E0B" fillOpacity="0.35" />
      <circle cx="42.5" cy="42" r="2" fill="#F59E0B" fillOpacity="0.35" />
    </svg>
  );
}
