import { headerView, views } from "./views.js";

export default defineTemplate({
  id: "memory",
  title: "Memory",
  description: "Curate durable facts and preferences with the Memory Planner.",
  headerView,
  report: {
    template: "./report.md",
    views,
  },
  before(action) {
    return action.type === "report.commit"
      ? Deny("The Memory report is generated from Markdown entries. Curate entries with perga_memory put and delete.")
      : Allow();
  },
});
