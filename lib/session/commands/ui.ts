import type { CommandHost } from "./host";
import type { CommandOf } from "../../pi/session-commands";

import { ExtensionUiResponse } from "../../types";
/** ui command handlers (stage C2-4); send() dispatches on command.type. */

export async function handleExtensionUiResponseCommand(host: CommandHost, command: CommandOf<"extension_ui_response">): Promise<unknown> {
        host.resolveExtensionUiResponse(command as ExtensionUiResponse);
        return null;
}

export async function handleExtensionUiInputCommand(host: CommandHost, command: CommandOf<"extension_ui_input">): Promise<unknown> {
        host.handleExtensionUiInput(command.id as string, command.data as string);
        return null;
}

