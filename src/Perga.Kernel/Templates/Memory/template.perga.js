import { headerView, compute } from "./compute.js";

export default defineTemplate({
  id: "memory",
  title: "Memory",
  description: "Curate durable facts and preferences with the Memory Planner.",
  headerView,
  compute,
  report: {
    template: "./report.md",
  },
  before(action) {
    return action.type === "report.commit"
      ? Deny("The Memory report is generated from Markdown entries. Curate entries with perga_memory put and delete.")
      : Allow();
  },
});
