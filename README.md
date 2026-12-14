# Oracle A1 Capacity Watcher

A Node.js background worker for Render. It checks for an existing instance named
`all_in_one`, attempts to launch an Oracle `VM.Standard.A1.Flex` instance when
none exists, retries on capacity errors, and emails when Oracle accepts a launch.

## Existing target configuration

- Region: `ap-mumbai-1`
- Availability domain: supply the full AD name returned by OCI
- Compartment: `coder_sky (root)` (supply its OCID)
- VCN: `my-free-vcn`
- Subnet: `my-free-public-subnet` (supply its OCID)
- Instance: `all_in_one`
- Shape: `VM.Standard.A1.Flex`
- OCPU: 1
- Memory: 6 GB
- Image: Oracle Linux 9 (supply the image OCID)

The script does not create a VCN or subnet. It uses the existing subnet and image.

## Deploy to Render

Create a **Background Worker**:
- Build command: `npm install`
- Start command: `npm start`

Add the variables from `.env.example` in Render's Environment settings.
Do not commit `.env`, private keys, or passwords.

## Local test

1. Copy `.env.example` to `.env`.
2. Fill every required value.
3. Run `npm install`.
4. Run `npm start`.

The worker checks immediately and then according to `CHECK_INTERVAL_MINUTES`.

## Security and billing

- The script refuses any shape other than `VM.Standard.A1.Flex`.
- Oracle Always Free eligibility and actual charges depend on your tenancy,
  resource limits, region, and current Oracle terms. Verify in the console.
- A successful launch API response means Oracle accepted the request; the
  instance may still be provisioning.
- Keep your OCI API private key and Gmail App Password secret.
- The worker must remain running. Render Background Worker plans may incur
  charges; check current Render pricing before deploying.

## Notes

This is a simple single-worker scheduler. Run only one Render worker instance
for this repository to avoid concurrent launch attempts. The in-memory
`creationAccepted` flag resets if the worker restarts; the next run checks
Oracle for the named instance before attempting another launch.
