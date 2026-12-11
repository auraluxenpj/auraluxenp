-- Idempotent Website-side acknowledgement of Management-expired checkouts.
-- Only unpaid pending orders can be cancelled. Every operation gets a proof
-- tombstone so a delayed checkout cannot register a proof after expiry.

begin;

create or replace function public.reconcile_expired_management_checkout_orders(
  p_operations jsonb
) returns jsonb
language plpgsql
security definer
set search_path='public'
as $$
declare
  v_item record;
  v_order public.orders%rowtype;
  v_proof public.website_inventory_reservation_proofs%rowtype;
  v_order_count integer;
  v_processed integer:=0;
  v_cancelled integer:=0;
  v_tombstones integer:=0;
  v_reconciled uuid[]:='{}'::uuid[];
  v_blocked jsonb:='[]'::jsonb;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Service role required.' using errcode='42501';
  end if;
  if p_operations is null or jsonb_typeof(p_operations) is distinct from 'array'
     or jsonb_array_length(p_operations)>500 then
    raise exception 'Invalid expiry reconciliation batch.' using errcode='22023';
  end if;
  if exists (
    select 1 from jsonb_to_recordset(p_operations) as x(operation_id uuid,source_key text)
     group by x.operation_id having count(*)>1
  ) then
    raise exception 'Duplicate operation IDs in reconciliation batch.' using errcode='22023';
  end if;

  for v_item in
    select x.operation_id,btrim(x.source_key) source_key
      from jsonb_to_recordset(p_operations) as x(operation_id uuid,source_key text)
     order by x.operation_id
  loop
    if v_item.operation_id is null or v_item.source_key is null
       or length(v_item.source_key) not between 1 and 160 then
      raise exception 'Invalid operation reference in reconciliation batch.' using errcode='22023';
    end if;

    select count(*) into v_order_count
      from public.orders o
     where o.inventory_operation_id=v_item.operation_id
        or o.checkout_key=v_item.source_key;

    if v_order_count>1 then
      v_blocked:=v_blocked||jsonb_build_array(jsonb_build_object(
        'operationId',v_item.operation_id,'reason','multiple_or_conflicting_orders'
      ));
      continue;
    end if;

    if v_order_count=1 then
      select * into v_order
        from public.orders o
       where o.inventory_operation_id=v_item.operation_id
          or o.checkout_key=v_item.source_key
       for update;

      if v_order.inventory_operation_id is distinct from v_item.operation_id
         or v_order.checkout_key is distinct from v_item.source_key then
        v_blocked:=v_blocked||jsonb_build_array(jsonb_build_object(
          'operationId',v_item.operation_id,'reason','order_identity_mismatch'
        ));
        continue;
      end if;

      select * into v_proof
        from public.website_inventory_reservation_proofs p
       where p.operation_id=v_item.operation_id
       for update;
      if not found or v_proof.source_type<>'order'
         or v_proof.source_key<>v_item.source_key
         or v_proof.consumed_at is null
         or v_proof.consumed_reference is distinct from ('order:'||v_order.id::text) then
        v_blocked:=v_blocked||jsonb_build_array(jsonb_build_object(
          'operationId',v_item.operation_id,'reason','reservation_proof_mismatch'
        ));
        continue;
      end if;

      if v_order.status='cancelled' and v_order.payment_status='unpaid' then
        -- Idempotent retry after a previous Worker run committed the cancellation.
        update public.website_inventory_reservation_proofs
           set cancelled_at=coalesce(cancelled_at,now())
         where operation_id=v_item.operation_id;
        v_processed:=v_processed+1;
        v_reconciled:=array_append(v_reconciled,v_item.operation_id);
      elsif v_order.status='pending' and v_order.payment_status='unpaid' then
        update public.orders set status='cancelled'
         where id=v_order.id and status='pending' and payment_status='unpaid';
        update public.website_inventory_reservation_proofs
           set cancelled_at=coalesce(cancelled_at,now())
         where operation_id=v_item.operation_id;
        v_cancelled:=v_cancelled+1;
        v_processed:=v_processed+1;
        v_reconciled:=array_append(v_reconciled,v_item.operation_id);
      else
        v_blocked:=v_blocked||jsonb_build_array(jsonb_build_object(
          'operationId',v_item.operation_id,
          'reason','order_not_pending_unpaid',
          'orderStatus',v_order.status,
          'paymentStatus',v_order.payment_status
        ));
      end if;
      continue;
    end if;

    -- No order exists yet. Cancel an unused proof, or insert a tombstone so a
    -- delayed checkout cannot register this already-expired operation later.
    select * into v_proof
      from public.website_inventory_reservation_proofs p
     where p.operation_id=v_item.operation_id
     for update;

    if found then
      if v_proof.source_type<>'order' or v_proof.source_key<>v_item.source_key
         or v_proof.consumed_at is not null then
        v_blocked:=v_blocked||jsonb_build_array(jsonb_build_object(
          'operationId',v_item.operation_id,'reason','existing_proof_cannot_be_tombstoned'
        ));
        continue;
      end if;
      update public.website_inventory_reservation_proofs
         set cancelled_at=coalesce(cancelled_at,now())
       where operation_id=v_item.operation_id;
    else
      insert into public.website_inventory_reservation_proofs(
        operation_id,source_type,source_key,cancelled_at
      ) values(v_item.operation_id,'order',v_item.source_key,now());
      v_tombstones:=v_tombstones+1;
    end if;

    v_processed:=v_processed+1;
    v_reconciled:=array_append(v_reconciled,v_item.operation_id);
  end loop;

  return jsonb_build_object(
    'processed',v_processed,
    'cancelledPendingOrders',v_cancelled,
    'tombstonesCreated',v_tombstones,
    'reconciledOperationIds',to_jsonb(v_reconciled),
    'blockedOperationIds',v_blocked
  );
end;
$$;

revoke all on function public.reconcile_expired_management_checkout_orders(jsonb)
  from public,anon,authenticated;
grant execute on function public.reconcile_expired_management_checkout_orders(jsonb)
  to service_role;

commit;
