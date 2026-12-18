/**
 * The projects this site makes private. Each one lives in src/projects/<id>/ (its page) and projects/<id>/ at the repo
 * root (its integration, testable without the site). Adding one: a folder in both, and an entry here.
 *
 * Their names and logos only identify whose public contracts the page talks to. None of these projects runs, endorses
 * or is affiliated with this site.
 */
export interface ProjectCard {
  id: string;
  name: string;
  logo: string;
  logoBg: string;
  tagline: string;
  blurb: string;
  status: "live" | "soon";
  site: string;
}

export const PROJECTS: ProjectCard[] = [
  {
    id: "eloscape",
    name: "Eloscape",
    logo: "/projects/eloscape/logo.svg",
    logoBg: "#0d0d0f",
    tagline: "Stake HYPE on any block, privately.",
    blurb: "Mine Eloscape's grid without showing your wallet, your blocks or your size.",
    status: "live",
    site: "https://eloscape.com",
  },
  {
    id: "montra",
    name: "Montra",
    logo: "/projects/montra/logo.png",
    logoBg: "#0d0d0f",
    tagline: "Launch tokens, privately.",
    blurb: "Launch on Montra paired with HYPE, KNTQ or USDC without showing your wallet as the dev. Creator fees come back to your private balance.",
    status: "live",
    site: "https://montramarkets.xyz",
  },
  {
    id: "trade",
    name: "Trade",
    logo: "/tokens/hype.svg",
    logoBg: "#0d0d0f",
    tagline: "Buy and sell tokens, privately.",
    blurb: "Trade Montra and Ascend tokens from your private balance in HYPE, KNTQ or USDC. Your wallet never trades, and every sale comes back private.",
    status: "live",
    site: "https://montramarkets.xyz",
  },
  {
    id: "pantheon",
    name: "Pantheon",
    logo: "/projects/pantheon/logo.svg",
    logoBg: "#0c0a1f",
    tagline: "Trade perps, privately.",
    blurb: "Open Pantheon perps from a fresh address for every position, paid from your private balance. Your wallet never trades.",
    status: "live",
    site: "https://pantheonperps.com",
  },
  {
    id: "hyperflow",
    name: "HyperFlow HI",
    logo: "/projects/hyperflow/logo.svg",
    logoBg: "#0b0b12",
    tagline: "Pay for AI without your wallet or your name on it.",
    blurb: "Buy HyperFlow's AI credits from your private balance, through a fresh AI identity. HyperFlow and the model still see your prompts.",
    status: "live",
    site: "https://hi.hyperflow.fun",
  },
];
