// Upstream repositories of each repository, in deploy order. The deploy releases a repository
// once its upstream ones are released, the merge request updates the branches in the same order

export const cpp = {
  OpenGeode: [],
  "OpenGeode-Stochastic": ["OpenGeode"],
  "OpenGeode-IO": ["OpenGeode"],
  "OpenGeode-Geosciences": ["OpenGeode"],
  "OpenGeode-GeosciencesIO": ["OpenGeode", "OpenGeode-IO", "OpenGeode-Geosciences"],
  "OpenGeode-Inspector": ["OpenGeode-GeosciencesIO"],
  "OpenGeode-Inspector_Geosciences": ["OpenGeode-Inspector"],
  "Geode-Common_private": ["OpenGeode"],
  "Geode-Viewables_private": ["OpenGeode-GeosciencesIO", "Geode-Common_private"],
  "Geode-Conversion_private": ["OpenGeode-Inspector", "Geode-Common_private"],
  "Geode-Background_private": ["OpenGeode-Inspector", "Geode-Common_private"],
  "Geode-Simplex_private": [
    "OpenGeode-IO",
    "OpenGeode-Inspector",
    "Geode-Conversion_private",
    "Geode-Background_private",
  ],
  "Geode-Hybrid_private": ["Geode-Simplex_private"],
  "Geode-Hybrid_Geosciences_private": [
    "OpenGeode-Geosciences",
    "OpenGeode-Inspector",
    "Geode-Conversion_private",
    "Geode-Background_private",
  ],
  "Geode-Explicit_private": [
    "OpenGeode-Inspector",
    "Geode-Conversion_private",
    "Geode-Background_private",
  ],
  "Geode-Explicit_Geosciences_private": ["OpenGeode-Geosciences", "Geode-Explicit_private"],
  "Geode-Implicit_private": ["Geode-Explicit_private", "Geode-Simplex_private"],
  "Geode-DHI": [
    "Geode-Explicit_private",
    "Geode-Implicit_private",
    "Geode-Simplex_private",
    "Geode-Hybrid_Geosciences_private",
  ],
  "Geode-SLB": ["Geode-Explicit_private", "Geode-Simplex_private"],
  "Geode-Fracsima": ["Geode-Explicit_private", "Geode-Simplex_private"],
};

export const web = {
  Style: [],
  "Cloud-API": [],
  "OpenGeodeWeb-Router": [],
  "OpenGeodeWeb-Microservice": [],
  "OpenGeodeWeb-Back": ["OpenGeodeWeb-Microservice"],
  "Vease-Back": ["OpenGeodeWeb-Back"],
  "Vease-Modeling-Back": ["OpenGeodeWeb-Back"],
  "PEGGHy-Back": ["OpenGeodeWeb-Back"],
  "OpenGeodeWeb-Viewer": ["Style", "OpenGeodeWeb-Microservice"],
  "Vease-Viewer": ["OpenGeodeWeb-Viewer"],
  "PEGGHy-Viewer": ["OpenGeodeWeb-Viewer"],
  "OpenGeodeWeb-Front": ["Style", "OpenGeodeWeb-Back", "OpenGeodeWeb-Viewer", "Cloud-API"],
  Vease: ["Vease-Back", "Vease-Viewer", "OpenGeodeWeb-Front", "OpenGeodeWeb-Router"],
  "Vease-Modeling": ["Vease-Modeling-Back", "Vease"],
  PEGGHy: ["PEGGHy-Back", "PEGGHy-Viewer", "OpenGeodeWeb-Front", "OpenGeodeWeb-Router"],
};
