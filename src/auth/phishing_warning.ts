export const CONNECTION_WARNING = "Big Red Cloud will never send you a RED company connection link by email. Only continue if you personally initiated this connection from your own AI platform. If you received this link through an unexpected email or message, do not enter your API key or connect your companies.";
export const CONNECTION_ACKNOWLEDGEMENT = "I confirm that I personally initiated this RED connection and understand that I must never enter company API keys in response to an unsolicited connection link.";
export const connectionWarning = `<div class="trust-note" role="alert"><strong>${CONNECTION_WARNING}</strong></div>
<label class="connection-ack"><input name="warningAcknowledged" type="checkbox" value="yes" required> <span>${CONNECTION_ACKNOWLEDGEMENT}</span></label>
<p class="connection-ack-error" role="alert">Select the acknowledgement checkbox to continue.</p>`;
