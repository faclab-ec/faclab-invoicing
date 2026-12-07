# Cambios en los contratos

Cada versión de un mensaje, qué cambió y en qué orden se desplegó. Las reglas de compatibilidad
están en [README.md](README.md#versiones-y-compatibilidad).

## v1 de todos los mensajes: versión inicial (2026-12)

Antes del piloto, sin mensajes reales en vuelo, los contratos se consolidan en una sola versión
inicial. Las versiones anteriores y su historia quedan en el historial de Git y en los documentos de
sesiones de `docs/architecture/sessions/`.

- **`sales.confirmed` v1**: la forma de la que era v3. Además, `payload.branch_id` (entero, nunca
  `null`) y `items[].construction_material_code` (nulable) son obligatorios.
- **`credit_notes.requested` v1**: la forma de la que era v2, con los mismos dos campos
  obligatorios.
- **`invoices` v1**: sin cambio de forma, pero solo admite `InvoiceAuthorized` (`status`
  `authorized`) e `InvoiceRejected` (`rejected`); `reason` va siempre en el rechazo (texto o `null`)
  y nunca en la autorización.
- **`credit_notes.results` v1**: sin cambios.
- **`schema_version` es obligatorio** en todos: ya no hay mensajes «anteriores a v1». Un mensaje
  sin él se trata como una versión desconocida. faclab-invoicing deja de aceptar `sales.confirmed`
  v2 y v3 y `credit_notes.requested` v2, y ya no tiene `SALES_V1_TENANT_ID`.
- **Despliegue**: `schema_version: 1` cambia de significado, así que core e invoicing se despliegan
  juntos. Antes, el outbox del core no debe tener mensajes pendientes, y los `dead_letters` de
  invoicing con mensajes de las versiones anteriores se descartan: ya no se pueden reprocesar. En la
  [matriz de compatibilidad](https://github.com/faclab-ec/faclab-infra/blob/master/deploy/production/COMPATIBILITY.md),
  la fila de cada uno exige en **Requiere** la versión del otro que trae este cambio. Sin eso,
  `compat.py` daría por compatible el core nuevo con invoicing 0.1.0, que acepta `sales.confirmed`
  v1 pero con su forma anterior.
- **Vuelta atrás**: revertir los dos servicios juntos.
