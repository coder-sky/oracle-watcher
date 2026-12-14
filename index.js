import "dotenv/config";
import * as oci from "oci-sdk";
import cron from "node-cron";
import { Resend } from "resend";

import express from "express";

const env = process.env;

const required = [
  "OCI_USER_OCID",
  "OCI_TENANCY_OCID",
  "OCI_FINGERPRINT",
  "OCI_PRIVATE_KEY_B64",
  "OCI_COMPARTMENT_OCID",
  "OCI_AVAILABILITY_DOMAIN",
  "OCI_SUBNET_OCID",
  "OCI_IMAGE_OCID",
  "OCI_SSH_PUBLIC_KEY",
  "RESEND_API_KEY",
  "NOTIFY_EMAIL",
];

const missing = required.filter((key) => !env[key]?.trim());

if (missing.length) {
  throw new Error(`Missing environment variables: ${missing.join(", ")}`);
}

const config = {
  userId: env.OCI_USER_OCID.trim(),
  tenancyId: env.OCI_TENANCY_OCID.trim(),
  fingerprint: env.OCI_FINGERPRINT.trim(),
  region: env.OCI_REGION || "ap-mumbai-1",

  privateKey: Buffer.from(env.OCI_PRIVATE_KEY_B64.trim(), "base64").toString(
    "utf8",
  ),

  passphrase: env.OCI_KEY_PASSPHRASE || null,

  compartmentId: env.OCI_COMPARTMENT_OCID.trim(),
  availabilityDomain: env.OCI_AVAILABILITY_DOMAIN.trim(),
  subnetId: env.OCI_SUBNET_OCID.trim(),
  imageId: env.OCI_IMAGE_OCID.trim(),

  instanceName: env.OCI_INSTANCE_NAME || "all_in_one",
  shape: env.OCI_SHAPE || "VM.Standard.A1.Flex",
  ocpus: Number(env.OCI_OCPUS || 1),
  memoryInGBs: Number(env.OCI_MEMORY_GB || 6),

  sshPublicKey: env.OCI_SSH_PUBLIC_KEY.trim(),
  interval: Number(env.CHECK_INTERVAL_MINUTES || 5),
  demoMode: env.DEMO_MODE === "true",
};

// --------------------------------------------------
// Configuration validation
// --------------------------------------------------

if (config.shape !== "VM.Standard.A1.Flex") {
  throw new Error("Safety check: only VM.Standard.A1.Flex is permitted.");
}

if (
  !Number.isInteger(config.interval) ||
  config.interval < 1 ||
  config.interval > 59
) {
  throw new Error("CHECK_INTERVAL_MINUTES must be between 1 and 59.");
}

if (
  !Number.isFinite(config.ocpus) ||
  config.ocpus < 1 ||
  !Number.isFinite(config.memoryInGBs) ||
  config.memoryInGBs < 1
) {
  throw new Error("Invalid OCPU or memory configuration.");
}

if (
  !config.privateKey.includes("BEGIN") ||
  !config.privateKey.includes("PRIVATE KEY")
) {
  throw new Error("OCI_PRIVATE_KEY_B64 is not a valid PEM private key.");
}

// --------------------------------------------------
// Logger
// --------------------------------------------------

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// --------------------------------------------------
// Email configuration (Resend)
// --------------------------------------------------

const resend = new Resend(env.RESEND_API_KEY.trim());
const resendFrom = (env.RESEND_FROM || "onboarding@resend.dev").trim();

function textToHtml(text) {
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return `<pre style="font-family: sans-serif; white-space: pre-wrap;">${escaped}</pre>`;
}

async function sendEmail(subject, text) {
  try {
    const { data, error } = await resend.emails.send({
      from: resendFrom,
      to: env.NOTIFY_EMAIL.trim(),
      subject,
      html: textToHtml(text),
      text,
    });

    if (error) {
      log(
        `Email notification failed: ${error.message || JSON.stringify(error)}`,
      );
      return false;
    }

    log(`Email notification sent${data?.id ? ` (id: ${data.id})` : ""}.`);
    return true;
  } catch (error) {
    log(`Email notification failed: ${error.message}`);
    return false;
  }
}

// --------------------------------------------------
// OCI authentication
// --------------------------------------------------

const region = oci.common.Region.fromRegionId(config.region);

const provider = new oci.common.SimpleAuthenticationDetailsProvider(
  config.tenancyId,
  config.userId,
  config.fingerprint,
  config.privateKey,
  config.passphrase,
  region,
);

const computeClient = new oci.core.ComputeClient({
  authenticationDetailsProvider: provider,
});

// --------------------------------------------------
// Instance lookup
// --------------------------------------------------

async function findExistingInstance() {
  let page;

  do {
    const response = await computeClient.listInstances({
      compartmentId: config.compartmentId,
      availabilityDomain: config.availabilityDomain,
      page,
      limit: 100,
    });

    const existing = (response.items || []).find(
      (instance) =>
        instance.displayName === config.instanceName &&
        instance.lifecycleState !== "TERMINATED" &&
        instance.lifecycleState !== "TERMINATING",
    );

    if (existing) {
      return existing;
    }

    page = response.opcNextPage;
  } while (page);

  return null;
}

// --------------------------------------------------
// Instance creation
// --------------------------------------------------

async function createInstance() {
  const launchDetails = {
    availabilityDomain: config.availabilityDomain,
    compartmentId: config.compartmentId,
    displayName: config.instanceName,
    shape: config.shape,

    shapeConfig: {
      ocpus: config.ocpus,
      memoryInGBs: config.memoryInGBs,
    },

    sourceDetails: {
      sourceType: "image",
      imageId: config.imageId,
    },

    createVnicDetails: {
      subnetId: config.subnetId,
      assignPublicIp: true,
    },

    metadata: {
      ssh_authorized_keys: config.sshPublicKey,
    },
  };

  const response = await computeClient.launchInstance({
    launchInstanceDetails: launchDetails,
  });

  return response.instance;
}

// --------------------------------------------------
// OCI error classification
// --------------------------------------------------

function getErrorDetails(error) {
  return [
    error?.message,
    error?.code,
    error?.statusCode,
    error?.opcRequestId,
    error?.response?.status,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function isCapacityError(error) {
  const message = getErrorDetails(error);

  return (
    message.includes("out of capacity") ||
    message.includes("outofhostcapacity") ||
    message.includes("insufficientcapacity") ||
    message.includes("not enough capacity")
  );
}

function isPermanentError(error) {
  const message = getErrorDetails(error);

  return (
    message.includes("notauthorized") ||
    message.includes("authentication failed") ||
    message.includes("invalidparameter") ||
    message.includes("invalid ocid") ||
    message.includes("not found") ||
    message.includes("notauthorizedor not found")
  );
}

// --------------------------------------------------
// Watcher state
// --------------------------------------------------

let isRunning = false;
let creationAccepted = false;
let scheduler = null;


const app = express();

app.get("/", (req, res) => {
  res.status(200).send("Oracle A1 Capacity Watcher is running.");
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "oracle-capacity-watcher",
    region: config.region,
    instance: config.instanceName,
    demoMode: config.demoMode,
    scheduler: scheduler ? "active" : "inactive",
    timestamp: new Date().toISOString(),
  });
});

const PORT = process.env.PORT || 10000;

app.listen(PORT, "0.0.0.0", () => {
  log(`Health server listening on port ${PORT}`);
});

// --------------------------------------------------
// Main capacity check
// --------------------------------------------------

async function main() {
  if (isRunning) {
    log("Previous check is still running. Skipping this cycle.");
    return;
  }

  if (creationAccepted) {
    log("Launch already accepted. No further attempts required.");
    return;
  }

  isRunning = true;

  try {
    log("------------------------------------------");
    log("Oracle A1 capacity check started.");

    log(
      `Instance=${config.instanceName}; ` +
        `Shape=${config.shape}; ` +
        `AD=${config.availabilityDomain}`,
    );

    // First check whether the instance already exists.
    const existing = await findExistingInstance();

    if (existing) {
      creationAccepted = true;

      log(
        `Instance already exists: ${existing.id} ` +
          `(${existing.lifecycleState}).`,
      );

      await sendEmail(
        "Oracle instance already exists",
        [
          "The requested Oracle instance was found.",
          "",
          `Name: ${existing.displayName}`,
          `OCID: ${existing.id}`,
          `Shape: ${existing.shape}`,
          `State: ${existing.lifecycleState}`,
          `Region: ${config.region}`,
          "",
          "The watcher will stop attempting further launches.",
        ].join("\n"),
      );

      return;
    }

    log("No matching instance found. Attempting launch.");

    // Attempt to launch.
    const instance = await createInstance();

    // Mark accepted immediately, before sending email.
    creationAccepted = true;

    log(`Launch request accepted. Instance OCID: ${instance.id}`);
    log(`Initial lifecycle state: ${instance.lifecycleState}`);

    await sendEmail(
      "Oracle A1 instance launch request accepted",
      [
        "Oracle accepted the instance launch request.",
        "",
        `Name: ${instance.displayName}`,
        `OCID: ${instance.id}`,
        `Shape: ${instance.shape}`,
        `OCPU: ${config.ocpus}`,
        `Memory: ${config.memoryInGBs} GB`,
        `Availability Domain: ${config.availabilityDomain}`,
        `Region: ${config.region}`,
        `Lifecycle state: ${instance.lifecycleState}`,
        "",
        "The request being accepted does not mean provisioning is complete.",
        "Open Oracle Cloud Console to monitor the instance.",
      ].join("\n"),
    );

    log("Watcher will not submit another launch request.");
  } catch (error) {
    if (isCapacityError(error)) {
      log("Oracle A1 capacity unavailable.");
      log(`Details: ${error.message}`);
      log(`Next retry in ${config.interval} minute(s).`);
    } else {
      log(`OCI check/launch error: ${error.message}`);
      log(`OCI error code: ${error.code || "unknown"}`);

      if (isPermanentError(error)) {
        log(
          "This looks like a configuration or permission error. " +
            "The watcher will remain active and retry, but the problem " +
            "should be corrected.",
        );
      } else {
        log("Temporary or unclassified error. Will retry next cycle.");
      }
    }
  } finally {
    isRunning = false;
    log("Capacity check finished.");
    log("------------------------------------------");
  }
}

// --------------------------------------------------
// Application startup
// --------------------------------------------------

async function start() {
  log("Oracle A1 Capacity Watcher starting.");
  log(`Region: ${config.region}`);
  log(`Instance: ${config.instanceName}`);
  log(`Demo mode: ${config.demoMode ? "ENABLED" : "DISABLED"}`);

  log(`Email notifications configured via Resend (from: ${resendFrom}).`);

  // DEMO MODE: Send test email and exit without OCI launch
  if (config.demoMode) {
    log("DEMO MODE enabled. Oracle launch is disabled.");

    await sendEmail(
      "TEST - Oracle A1 Capacity Watcher",
      [
        "This is a test email from Oracle A1 Capacity Watcher.",
        "",
        "Resend email delivery test.",
        "",
        `Date: ${new Date().toISOString()}`,
        `Region: ${config.region}`,
        `Instance name: ${config.instanceName}`,
        `Shape: ${config.shape}`,
        "",
        "DEMO MODE is enabled.",
        "No Oracle instance launch was attempted.",
      ].join("\n"),
    );

    log("Demo test completed.");
    return;
  }

  // Normal mode: Start scheduler
  scheduler = cron.schedule(`*/${config.interval} * * * *`, async () => {
    await main();
  });

  log("Scheduler active.");

  await main();

  log("Watcher is running.");
}

// --------------------------------------------------
// Graceful shutdown
// --------------------------------------------------

function shutdown(signal) {
  log(`${signal} received. Shutting down watcher.`);

  if (scheduler) {
    scheduler.stop();
  }

  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// --------------------------------------------------
// Start application
// --------------------------------------------------

start().catch((error) => {
  log(`Startup error: ${error.message}`);
  log("The process will remain alive, but check the configuration.");
});
