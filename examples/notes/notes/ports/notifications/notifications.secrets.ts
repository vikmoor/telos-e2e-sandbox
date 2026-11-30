import { secret } from "telos/secret";

/** Where the webhook adapter posts events. Set locally with: echo -n <url> | telos secret set NotesWebhookUrl */
export const webhookUrl = secret("NotesWebhookUrl");
