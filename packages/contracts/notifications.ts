import type { JobState } from "./jobs";
export type NotificationRequest = {
  message: string;
  recipient?: string;
  retry?: boolean;
};
export type Notification = {
  id: string;
  message: string;
  read: boolean;
  created: number;
  delivery: JobState[];
};
export type NotificationsApi = {
  "bay.notifications.v1.create": {
    input: NotificationRequest;
    output: { id: string };
  };
  "bay.notifications.v1.list": {
    input: { offset?: number };
    output: Notification[];
  };
  "bay.notifications.v1.read": { input: { id: string }; output: null };
};
export type Delivery = { token: string; message: string; key: string };
export type DeliveryResult = "delivered" | "invalid" | "failed";
export function deliveryMethod(channel: string) {
  if (!/^[a-z][a-z0-9_]*$/.test(channel)) throw Error("bad channel");
  return "notify." + channel + ".v1.deliver";
}
