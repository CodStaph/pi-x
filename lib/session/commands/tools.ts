import type { CommandHost } from "./host";
import type { CommandOf } from "../../pi/session-commands";

import { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import type { ToolInfo } from "../../pi-types";
import { setFollowUpMode, setSteeringMode } from "../../pi/capabilities";
/** tools command handlers (stage C2-4); send() dispatches on command.type. */

export async function handleGetToolsCommand(host: CommandHost, _command: CommandOf<"get_tools">): Promise<unknown> {
        // A hidden tool is withdrawn: pi ignores it when setting the active tools.
        const all: ToolInfo[] = host.inner.getAllTools().filter((t) => t.exposure !== "hidden");
        const active = new Set<string>(host.inner.getActiveToolNames());
        // The definition's description is not always what the model gets: `prepareLoadout`
        // hooks rewrite the declared ones (codemode lists its nested tools and the MCP types).
        const declared = new Map((host.inner.agent.state?.tools ?? []).map((t) => [t.name, t.description]));
        // Active and callable, but requests leave the declaration out: codemode's "only" mode
        // does this to active `direct` tools. The set is private to pi 0.99's AgentSession.
        const hiddenDeclarations: unknown = Reflect.get(host.inner, "_hiddenDeclarations");
        const hidden = hiddenDeclarations instanceof Set ? hiddenDeclarations : new Set<unknown>();
        return all.map((t) => ({
          ...t,
          description: declared.get(t.name) ?? t.description,
          active: active.has(t.name),
          declarationHidden: hidden.has(t.name),
        }));
}

export async function handleGetCommandsCommand(host: CommandHost, _command: CommandOf<"get_commands">): Promise<unknown> {
        const commands: SlashCommandInfo[] = [];
        for (const registered of host.inner.extensionRunner.getRegisteredCommands()) {
          commands.push({
            name: registered.invocationName,
            description: registered.description,
            source: "extension",
            sourceInfo: registered.sourceInfo,
          });
        }
        for (const template of host.inner.promptTemplates) {
          commands.push({
            name: template.name,
            description: template.description,
            source: "prompt",
            sourceInfo: template.sourceInfo,
          });
        }
        for (const skill of host.inner.resourceLoader.getSkills().skills) {
          commands.push({
            name: `skill:${skill.name}`,
            description: skill.description,
            source: "skill",
            sourceInfo: skill.sourceInfo,
          });
        }
        return { commands };
}

export async function handleSetToolsCommand(host: CommandHost, command: CommandOf<"set_tools">): Promise<unknown> {
        const toolNames = command.toolNames as string[];
        host.setActiveToolSelection(toolNames);
        return null;
}

export async function handleSetAutoCompactionCommand(host: CommandHost, command: CommandOf<"set_auto_compaction">): Promise<unknown> {
        host.inner.setAutoCompactionEnabled(command.enabled as boolean);
        return null;
}

export async function handleSetAutoRetryCommand(host: CommandHost, command: CommandOf<"set_auto_retry">): Promise<unknown> {
        host.inner.setAutoRetryEnabled(command.enabled as boolean);
        return null;
}

export async function handleSetSteeringModeCommand(host: CommandHost, command: CommandOf<"set_steering_mode">): Promise<unknown> {
        // Silently a no-op on a build without delivery modes, like the old `?.()`.
        setSteeringMode(host.inner, command.mode);
        return null;
}

export async function handleSetFollowUpModeCommand(host: CommandHost, command: CommandOf<"set_follow_up_mode">): Promise<unknown> {
        setFollowUpMode(host.inner, command.mode);
        return null;
}

