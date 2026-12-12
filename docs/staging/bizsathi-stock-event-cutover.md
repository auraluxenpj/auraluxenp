# BizSathi stock-event staging cutover notes

## Scope

This runbook applies only to the isolated Auraluxe Website staging Supabase project
`jnzqxmsukrmjwonqklna` and BizSathi staging Supabase project
`vtqrygqprjvlytwjdpov`. It is not a production runbook.

The staging SQL contract is installed as migration
`bizsathi_stock_event_projection_staging`. It is intentionally fail-closed.

## Verified staging identities

BizSathi staging:
- Auraluxe source business: `c0f0ed15-97e4-4859-ac8f-a2d4e81f5b01`.
- Current active branch: `ac9f1cd1-5e73-4f3d-b7ba-23caa6a5132b` (Nepalgunj Main Branch).
- Existing `website_inventory_integrations` row still points to branch
  `4c534ce0-3ab5-46e4-8804-37cf0d72f8db` and is disabled.
- `auraluxe_sync_control.stock_enabled=false` and
  `catalogue_enabled=false`.
- No per-SKU version rows, no stock outbox rows, and no source movement rows
  exist for this business in the four event-source tables.
- One staging test SKU is mapped end-to-end:
  `ZZ-STG-PUB-20261211-01`, with matching BizSathi and Auraluxe product/variant IDs.
  Its Auraluxe Website staging product and variant stock are both zero.

Auraluxe Website staging:
- `website_inventory_authority_enabled()` exists and reports enabled.
- Both sync flags are false.
- Approved source business/branch fields are NULL.
- Baseline and event tables are empty.
- No auth users exist in this staging project at present.

## Rollback-only tests completed

1. BizSathi publisher trigger test:
   - In a temporary transaction, the test enabled the source sync flag and temporarily
     moved the disabled integration binding to the current active branch.
   - A synthetic +1 receipt movement produced one pending outbox event with the
     expected event ID, business ID, active branch ID, mapped product/variant IDs,
     SKU and per-SKU version 1.
   - The transaction was deliberately rolled back.

2. Auraluxe receiver RPC test:
   - In a separate temporary transaction, a synthetic verified baseline was inserted
     using a temporary auth user, then the service-role RPC applied the matching event.
   - The first call returned `duplicate=false`; retrying the exact same event returned
     `duplicate=true`; stock was temporarily 1 inside the transaction.
   - The transaction was deliberately rolled back.

3. Receiver gate tests:
   - A mismatched branch was rejected.
   - The correct branch was still blocked when no verified baseline existed.
   - These temporary changes were rolled back.

Post-test read-only checks confirmed:
- BizSathi source sync flags remain false.
- BizSathi integration row remains disabled and points to the previous branch.
- BizSathi source outbox and version tables remain empty.
- No source stock operation or movement was retained.
- Auraluxe Website stock sync flags remain false and source identity fields remain NULL.
- Auraluxe baseline and event tables remain empty.
- Test auth user count remains zero.
- Auraluxe Website staging product and variant stock remain zero.
- Website staging stock totals remain unchanged at 1,716.

## Remaining gates — do not enable yet

1. Correct the BizSathi staging `website_inventory_integrations` binding to the
   verified active branch through a separately reviewed staging configuration change.
   Do not enable it as part of that correction.
2. Create/use a staging Auraluxe admin identity so the admin-only baseline registration
   RPC can be exercised. The staging Auth project currently has zero users.
3. Capture a signed-off physical count and BizSathi per-SKU `last_version` at the
   cutover boundary. Reconcile/drain any earlier pending events before registration.
4. Configure the Auraluxe Website staging source business and branch allowlist.
5. Register baselines while stock delivery remains disabled.
6. Run one controlled authenticated staging event through the real publisher endpoint,
   verify apply + duplicate retry + source acknowledgement, and verify both sides'
   stock and ledger.
7. Only after review, separately approve enabling stock event delivery.

No production configuration, migration, stock, orders, checkout or publication data
may be changed as part of this staging runbook.
