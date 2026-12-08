import type { ComponentProps } from "react";

type IconProps = ComponentProps<"svg"> & {
  name: "arrow" | "external" | "grid" | "graph" | "code" | "plus";
};

const paths = {
  arrow: "M4 12h16m-6-6 6 6-6 6",
  external: "M14 4h6v6m0-6L10 14m0-10H4v16h16v-6",
  grid: "M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z",
  graph: "m5 6 14 3-8 10L5 6m0 0 6 13M5 3v6m-3-3h6m8 3h6m-3-3v6M8 19h6m-3-3v6",
  code: "m8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18",
  plus: "M12 5v14M5 12h14",
};

export function Icon({ name, ...props }: IconProps) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d={paths[name]} />
    </svg>
  );
}
