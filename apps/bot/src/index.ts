import { Client, Events, GatewayIntentBits, MessageFlags } from "discord.js";
import {
  REGISTER_COMMAND_NAME,
  REGISTER_MODAL_CUSTOM_ID,
  handleRegisterCommand,
  handleRegisterModalSubmit,
} from "./commands/register";
import { BotConfigError, readBotConfig } from "./config/env";
import { hasInteractionPermission } from "./guards/permission-guard";
import { createBackendClient } from "./services/backend-client";

// Guild commands are managed exclusively by scripts/register-commands.mjs.
const startBot = async (): Promise<void> => {
  const config = readBotConfig();
  const backendClient = createBackendClient({
    baseUrl: config.backendApiUrl,
    internalApiSecret: config.internalApiSecret,
  });
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.once(Events.ClientReady, () => {
    console.log("Discord Bot の準備ができました。");
  });
  client.on(Events.Error, () => {
    console.error("Discord クライアントでエラーが発生しました。");
  });
  client.on(Events.ShardError, () => {
    console.error("Discord Gateway でエラーが発生しました。");
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isCommand() && !interaction.isModalSubmit()) return;

    if (!hasInteractionPermission(interaction, config)) {
      try {
        await interaction.reply({
          content: "この操作を実行する権限がありません。",
          flags: MessageFlags.Ephemeral,
        });
      } catch {
        console.error("Discord への権限拒否応答に失敗しました。");
      }
      return;
    }

    try {
      if (interaction.isChatInputCommand() && interaction.commandName === REGISTER_COMMAND_NAME) {
        await handleRegisterCommand(interaction);
        return;
      }

      if (interaction.isModalSubmit() && interaction.customId === REGISTER_MODAL_CUSTOM_ID) {
        await handleRegisterModalSubmit(interaction, backendClient);
      }
    } catch {
      console.error("Discord インタラクションの処理に失敗しました。");
    }
  });

  await client.login(config.token);
};

void startBot().catch((error: unknown) => {
  console.error(
    error instanceof BotConfigError ? error.message : "Discord Bot の起動に失敗しました。",
  );
  process.exitCode = 1;
});
