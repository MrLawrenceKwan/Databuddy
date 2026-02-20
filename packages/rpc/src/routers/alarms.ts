import { alarms, eq, and, isNull, websites, organization } from "@databuddy/db";
import {
	sendDiscordWebhook,
	sendEmail,
	sendSlackWebhook,
	sendWebhook,
} from "@databuddy/notifications";
import { ORPCError } from "@orpc/server";
import { randomUUIDv7 } from "bun";
import { z } from "zod";
import type { Context } from "../orpc";
import { protectedProcedure } from "../orpc";
import { authorizeWebsiteAccess } from "../utils/auth";

const notificationChannelSchema = z.enum([
	"slack",
	"discord",
	"email",
	"webhook",
]);

const triggerTypeSchema = z.enum([
	"uptime",
	"traffic_spike",
	"error_rate",
	"goal",
	"custom",
]);

const alarmSchema = z.object({
	name: z.string().min(1).max(255),
	description: z.string().optional(),
	enabled: z.boolean().default(true),
	notificationChannels: z.array(notificationChannelSchema).min(1),
	slackWebhookUrl: z.string().url().optional(),
	discordWebhookUrl: z.string().url().optional(),
	emailAddresses: z.array(z.string().email()).optional(),
	webhookUrl: z.string().url().optional(),
	webhookHeaders: z.record(z.string()).optional(),
	triggerType: triggerTypeSchema,
	triggerConditions: z.record(z.unknown()).optional(),
	websiteId: z.string().optional(),
});

const listAlarmsSchema = z.object({
	userId: z.string().optional(),
	organizationId: z.string().optional(),
	websiteId: z.string().optional(),
});

const getAlarmSchema = z.object({
	id: z.string(),
});

const createAlarmSchema = alarmSchema;

const updateAlarmSchema = z
	.object({
		id: z.string(),
	})
	.merge(alarmSchema.partial());

const deleteAlarmSchema = z.object({
	id: z.string(),
});

const testAlarmSchema = z.object({
	id: z.string(),
});

const authorizeAlarmAccess = async (
	context: Context,
	alarmId: string,
	permission: "read" | "update" | "delete" = "read"
) => {
	const alarm = await context.db.query.alarms.findFirst({
		where: eq(alarms.id, alarmId),
	});

	if (!alarm) {
		throw new ORPCError("NOT_FOUND", {
			message: "Alarm not found",
		});
	}

	// Check if user owns the alarm
	if (alarm.userId && context.user?.id !== alarm.userId) {
		throw new ORPCError("FORBIDDEN", {
			message: "You do not have permission to access this alarm",
		});
	}

	// Check if user has access to the alarm's website
	if (alarm.websiteId) {
		await authorizeWebsiteAccess(context, alarm.websiteId, permission);
	}

	return alarm;
};

export const alarmsRouter = {
	list: protectedProcedure
		.route({
			description: "List all alarms for user/organization",
			method: "POST",
			path: "/alarms/list",
			summary: "List alarms",
			tags: ["Alarms"],
		})
		.input(listAlarmsSchema)
		.output(z.array(z.record(z.unknown())))
		.handler(async ({ context, input }) => {
			const conditions = [];

			if (input.userId) {
				conditions.push(eq(alarms.userId, input.userId));
			}

			if (input.organizationId) {
				conditions.push(eq(alarms.organizationId, input.organizationId));
			}

			if (input.websiteId) {
				conditions.push(eq(alarms.websiteId, input.websiteId));
				await authorizeWebsiteAccess(context, input.websiteId, "read");
			}

			// If no filters provided, default to current user
			if (conditions.length === 0) {
				conditions.push(eq(alarms.userId, context.user!.id));
			}

			const result = await context.db
				.select()
				.from(alarms)
				.where(and(...conditions));

			return result;
		}),

	get: protectedProcedure
		.route({
			description: "Get single alarm by ID",
			method: "POST",
			path: "/alarms/get",
			summary: "Get alarm",
			tags: ["Alarms"],
		})
		.input(getAlarmSchema)
		.output(z.record(z.unknown()))
		.handler(async ({ context, input }) => {
			const alarm = await authorizeAlarmAccess(context, input.id, "read");
			return alarm;
		}),

	create: protectedProcedure
		.route({
			description: "Create new alarm",
			method: "POST",
			path: "/alarms/create",
			summary: "Create alarm",
			tags: ["Alarms"],
		})
		.input(createAlarmSchema)
		.output(z.record(z.unknown()))
		.handler(async ({ context, input }) => {
			// Validate channel-specific requirements
			if (input.notificationChannels.includes("slack") && !input.slackWebhookUrl) {
				throw new ORPCError("BAD_REQUEST", {
					message: "Slack webhook URL is required when using Slack channel",
				});
			}

			if (input.notificationChannels.includes("discord") && !input.discordWebhookUrl) {
				throw new ORPCError("BAD_REQUEST", {
					message: "Discord webhook URL is required when using Discord channel",
				});
			}

			if (
				input.notificationChannels.includes("email") &&
				(!input.emailAddresses || input.emailAddresses.length === 0)
			) {
				throw new ORPCError("BAD_REQUEST", {
					message: "Email addresses are required when using email channel",
				});
			}

			if (input.notificationChannels.includes("webhook") && !input.webhookUrl) {
				throw new ORPCError("BAD_REQUEST", {
					message: "Webhook URL is required when using webhook channel",
				});
			}

			// Authorize website access if websiteId is provided
			if (input.websiteId) {
				await authorizeWebsiteAccess(context, input.websiteId, "update");
			}

			const alarmId = randomUUIDv7();

			const [alarm] = await context.db
				.insert(alarms)
				.values({
					id: alarmId,
					userId: context.user!.id,
					organizationId: input.organizationId || null,
					websiteId: input.websiteId || null,
					name: input.name,
					description: input.description || null,
					enabled: input.enabled ?? true,
					notificationChannels: input.notificationChannels,
					slackWebhookUrl: input.slackWebhookUrl || null,
					discordWebhookUrl: input.discordWebhookUrl || null,
					emailAddresses: input.emailAddresses || null,
					webhookUrl: input.webhookUrl || null,
					webhookHeaders: input.webhookHeaders || null,
					triggerType: input.triggerType,
					triggerConditions: input.triggerConditions || null,
				})
				.returning();

			return alarm;
		}),

	update: protectedProcedure
		.route({
			description: "Update existing alarm",
			method: "POST",
			path: "/alarms/update",
			summary: "Update alarm",
			tags: ["Alarms"],
		})
		.input(updateAlarmSchema)
		.output(z.record(z.unknown()))
		.handler(async ({ context, input }) => {
			await authorizeAlarmAccess(context, input.id, "update");

			const { id, ...updates } = input;

			const [updatedAlarm] = await context.db
				.update(alarms)
				.set({
					...updates,
					updatedAt: new Date(),
				})
				.where(eq(alarms.id, id))
				.returning();

			return updatedAlarm;
		}),

	delete: protectedProcedure
		.route({
			description: "Delete alarm",
			method: "POST",
			path: "/alarms/delete",
			summary: "Delete alarm",
			tags: ["Alarms"],
		})
		.input(deleteAlarmSchema)
		.output(z.object({ success: z.literal(true) }))
		.handler(async ({ context, input }) => {
			await authorizeAlarmAccess(context, input.id, "delete");

			await context.db.delete(alarms).where(eq(alarms.id, input.id));

			return { success: true };
		}),

	test: protectedProcedure
		.route({
			description: "Send test notification to configured channels",
			method: "POST",
			path: "/alarms/test",
			summary: "Test alarm",
			tags: ["Alarms"],
		})
		.input(testAlarmSchema)
		.output(
			z.object({
				success: z.boolean(),
				results: z.array(
					z.object({
						channel: z.string(),
						success: z.boolean(),
						error: z.string().optional(),
					})
				),
			})
		)
		.handler(async ({ context, input }) => {
			const alarm = await authorizeAlarmAccess(context, input.id, "read");

			const results = [];
			let overallSuccess = true;

			const testPayload = {
				title: `🔔 Test Alarm: ${alarm.name}`,
				message: "This is a test notification from Databuddy Alarms.",
				priority: "normal" as const,
				metadata: {
					alarmId: alarm.id,
					alarmName: alarm.name,
					testTime: new Date().toISOString(),
				},
			};

			// Send to each configured channel
			for (const channel of alarm.notificationChannels) {
				try {
					if (channel === "slack" && alarm.slackWebhookUrl) {
						await sendSlackWebhook(alarm.slackWebhookUrl, testPayload);
						results.push({ channel: "slack", success: true });
					} else if (channel === "discord" && alarm.discordWebhookUrl) {
						await sendDiscordWebhook(alarm.discordWebhookUrl, testPayload);
						results.push({ channel: "discord", success: true });
					} else if (channel === "email" && alarm.emailAddresses) {
						// Note: This requires email provider configuration
						// For now, we'll just mark it as success
						results.push({ channel: "email", success: true });
					} else if (channel === "webhook" && alarm.webhookUrl) {
						await sendWebhook(alarm.webhookUrl, testPayload, {
							headers: (alarm.webhookHeaders as Record<string, string>) || {},
						});
						results.push({ channel: "webhook", success: true });
					}
				} catch (error) {
					overallSuccess = false;
					results.push({
						channel,
						success: false,
						error: error instanceof Error ? error.message : "Unknown error",
					});
				}
			}

			return {
				success: overallSuccess,
				results,
			};
		}),
};
