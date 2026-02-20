import { alarms, db, eq, and } from "@databuddy/db";
import {
	sendDiscordWebhook,
	sendSlackWebhook,
	sendWebhook,
} from "@databuddy/notifications";
import type { UptimeData } from "./types";
import { MonitorStatus } from "./types";
import { captureError, record } from "./lib/tracing";

interface AlarmContext {
	websiteId: string;
	url: string;
	statusCode: number;
	responseTime: number;
	consecutiveFailures: number;
	downSince?: Date;
	downtimeDuration?: number;
}

const failureTracking = new Map<
	string,
	{
		count: number;
		firstFailure: Date;
		lastStatus: MonitorStatus;
	}
>();

function getFailureCount(websiteId: string): number {
	return failureTracking.get(websiteId)?.count || 0;
}

function updateFailureTracking(
	websiteId: string,
	status: MonitorStatus
): number {
	const existing = failureTracking.get(websiteId);

	if (status === MonitorStatus.DOWN) {
		if (existing && existing.lastStatus === MonitorStatus.DOWN) {
			existing.count += 1;
			return existing.count;
		}

		failureTracking.set(websiteId, {
			count: 1,
			firstFailure: new Date(),
			lastStatus: MonitorStatus.DOWN,
		});
		return 1;
	}

	// Status is UP - reset tracking
	if (existing) {
		failureTracking.delete(websiteId);
	}
	return 0;
}

function getDowntimeDuration(websiteId: string): number | undefined {
	const tracking = failureTracking.get(websiteId);
	if (!tracking) return undefined;

	return Date.now() - tracking.firstFailure.getTime();
}

async function sendAlarmNotification(
	alarm: {
		id: string;
		name: string;
		notificationChannels: string[];
		slackWebhookUrl: string | null;
		discordWebhookUrl: string | null;
		emailAddresses: string[] | null;
		webhookUrl: string | null;
		webhookHeaders: unknown;
	},
	context: AlarmContext,
	eventType: "down" | "up"
): Promise<void> {
	const isDown = eventType === "down";

	const payload = isDown
		? {
				title: `🔴 Site Down: ${context.url}`,
				message: "Your website is not responding.",
				priority: "urgent" as const,
				metadata: {
					url: context.url,
					status: context.statusCode || "N/A",
					downSince: context.downSince?.toISOString() || new Date().toISOString(),
					consecutiveFailures: context.consecutiveFailures,
					responseTime: `${context.responseTime}ms`,
				},
			}
		: {
				title: `🟢 Site Recovered: ${context.url}`,
				message: "Your website is back online.",
				priority: "normal" as const,
				metadata: {
					url: context.url,
					downtimeDuration: context.downtimeDuration
						? `${Math.round(context.downtimeDuration / 1000 / 60)} minutes`
						: "Unknown",
					recoveredAt: new Date().toISOString(),
					responseTime: `${context.responseTime}ms`,
				},
			};

	const results = [];

	for (const channel of alarm.notificationChannels) {
		try {
			if (channel === "slack" && alarm.slackWebhookUrl) {
				await sendSlackWebhook(alarm.slackWebhookUrl, payload);
				results.push({ channel: "slack", success: true });
			} else if (channel === "discord" && alarm.discordWebhookUrl) {
				await sendDiscordWebhook(alarm.discordWebhookUrl, payload);
				results.push({ channel: "discord", success: true });
			} else if (channel === "email" && alarm.emailAddresses) {
				// Email sending would require email provider configuration
				// Placeholder for now
				results.push({ channel: "email", success: true });
			} else if (channel === "webhook" && alarm.webhookUrl) {
				await sendWebhook(alarm.webhookUrl, payload, {
					headers: (alarm.webhookHeaders as Record<string, string>) || {},
				});
				results.push({ channel: "webhook", success: true });
			}
		} catch (error) {
			captureError(error, {
				type: "alarm_notification_failed",
				alarmId: alarm.id,
				channel,
			});
			console.error(
				`[alarm] Failed to send notification to ${channel}:`,
				error instanceof Error ? error.message : String(error)
			);
			results.push({
				channel,
				success: false,
				error: error instanceof Error ? error.message : "Unknown error",
			});
		}
	}

	return;
}

export async function checkAndTriggerAlarms(
	uptimeData: UptimeData
): Promise<void> {
	return record("uptime.check_and_trigger_alarms", async () => {
		const websiteId = uptimeData.site_id;

		// Update failure tracking
		const consecutiveFailures = updateFailureTracking(
			websiteId,
			uptimeData.status
		);

		// Get all active uptime alarms for this website
		const uptimeAlarms = await db
			.select()
			.from(alarms)
			.where(
				and(
					eq(alarms.websiteId, websiteId),
					eq(alarms.enabled, true),
					eq(alarms.triggerType, "uptime")
				)
			);

		if (uptimeAlarms.length === 0) {
			return;
		}

		const tracking = failureTracking.get(websiteId);

		// Check each alarm's trigger conditions
		for (const alarm of uptimeAlarms) {
			const conditions = (alarm.triggerConditions as {
				consecutiveFailureThreshold?: number;
			}) || {};
			const threshold = conditions.consecutiveFailureThreshold || 3;

			// Trigger alarm on DOWN status after threshold
			if (
				uptimeData.status === MonitorStatus.DOWN &&
				consecutiveFailures === threshold
			) {
				await sendAlarmNotification(
					alarm,
					{
						websiteId,
						url: uptimeData.url,
						statusCode: uptimeData.http_code,
						responseTime: uptimeData.total_ms,
						consecutiveFailures,
						downSince: tracking?.firstFailure,
					},
					"down"
				);
			}

			// Trigger alarm on recovery (DOWN → UP)
			if (
				uptimeData.status === MonitorStatus.UP &&
				tracking?.lastStatus === MonitorStatus.DOWN &&
				tracking?.count >= threshold
			) {
				await sendAlarmNotification(
					alarm,
					{
						websiteId,
						url: uptimeData.url,
						statusCode: uptimeData.http_code,
						responseTime: uptimeData.total_ms,
						consecutiveFailures: 0,
						downtimeDuration: getDowntimeDuration(websiteId),
					},
					"up"
				);
			}
		}
	});
}
