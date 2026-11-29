/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["Inter", "PingFang SC", "Microsoft YaHei", "system-ui", "sans-serif"],
        mono: ["JetBrains Mono", "SFMono-Regular", "Menlo", "monospace"],
      },
      colors: {
        ink: {
          950: "#070b12",
          900: "#0b1220",
          800: "#111a2c",
          700: "#1a263c",
        },
        // Accent resolves through CSS variables so a scoped container (e.g. the
        // trajectory/context "harness" surface) can swap the teal theme for the
        // purple one without rewriting every utility class.
        accent: {
          DEFAULT: "rgb(var(--nf-accent-rgb) / <alpha-value>)",
          dim: "rgb(var(--nf-accent-dim-rgb) / <alpha-value>)",
        },
      },
    },
  },
  plugins: [],
};
