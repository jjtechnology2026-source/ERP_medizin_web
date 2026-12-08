import type { AuditLogEntry, AuditLogFilters } from "../types";
import { buildDateRangeParams } from "@/modules/core/utils/date";

export const AuditService = {
  buildParams(filters: AuditLogFilters, page: number, limit: number) {
    const params: Record<string, unknown> = {
      action: filters.action || undefined,
      entity_name: filters.entityName || undefined,
      entity_id: filters.entityId || undefined,
      user_id: filters.userId || undefined,
      limit,
      offset: (page - 1) * limit,
    };

    // El handler compara `timestamp <= $end_date`: borde inclusivo (último
    // milisegundo del día Caracas). Comportamiento sin cambios, ahora desde el
    // constructor único.
    const range = buildDateRangeParams(
      { desde: filters.startDate, hasta: filters.endDate },
      "inclusive",
    );
    if (range.start) {
      params.start_date = range.start;
    }
    if (range.end) {
      params.end_date = range.end;
    }

    return params;
  },

  normalizeAuditEntry(apiEntry: any): AuditLogEntry {
    return {
      id: apiEntry.id,
      action: apiEntry.action,
      entityName: apiEntry.entity_name ?? apiEntry.entityName,
      entityId: apiEntry.entity_id ?? apiEntry.entityId,
      userId: apiEntry.user_id ?? apiEntry.userId,
      timestamp: apiEntry.timestamp,
      oldValues: apiEntry.old_values ?? apiEntry.oldValues,
      newValues: apiEntry.new_values ?? apiEntry.newValues,
      ipAddress: apiEntry.ip_address ?? apiEntry.ipAddress,
      actorName: apiEntry.actor_name ?? apiEntry.actorName,
      userAgent: apiEntry.user_agent ?? apiEntry.userAgent,
    };
  },
};
