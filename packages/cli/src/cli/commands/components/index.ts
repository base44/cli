import { Command } from "commander";
import { getComponentsUploadCommand } from "./upload.js";

export function getComponentsCommand(): Command {
  return new Command("components")
    .description("Manage your workspace's My Components library")
    .addCommand(getComponentsUploadCommand());
}
