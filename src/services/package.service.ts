import { supabase } from '../config/supabase';
import { awsEmulatorService } from './aws-emulator.service';
import {
  CreatePackageInput,
  generateUuidV4,
  isValidTrackingCode,
  isValidUuidV4,
  PackageStatus,
  PriorityFilter,
  StatusFilter,
  WarehousePackage,
  WarehousePackageRow
} from '../models/package.model';

/**
 * Transformador puro e inmutable de fila PostgreSQL (snake_case) a entidad de dominio TypeScript (camelCase)
 */
export function mapRowToWarehousePackage(row: WarehousePackageRow): WarehousePackage {
  return Object.freeze({
    id: row.id,
    trackingCode: row.tracking_code,
    destinationHub: row.destination_hub,
    weightKg: typeof row.weight_kg === 'number' ? row.weight_kg : Number.parseFloat(String(row.weight_kg)),
    priority: row.priority,
    status: row.status,
    timestamp: new Date(row.timestamp),
    aisleBay: row.aisle_bay ?? 'CONVEYOR-C1 / S01',
    inspectorNotes: row.inspector_notes ?? ''
  });
}

type PackageListener = (packages: ReadonlyArray<WarehousePackage>) => void;

/**
 * Servicio de Dominio Logístico: PackageService (Tarea 1, Tarea 2, Tarea 3, Tarea 5 y RA 5)
 * - Consume 100% los datos directamente desde PostgreSQL en Supabase (`public.warehouse_packages`),
 *   iniciando con un snapshot inmutable vacío (`Object.freeze([])`) sin ningún array estático mockeado.
 * - Mantiene inmutabilidad estricta (`ReadonlyArray<WarehousePackage>`) en cada mutación CRUD
 *   y replica los cambios hacia el AWS Emulator (DynamoDB + SQS).
 * - Propaga todos los errores hacia la capa de presentación (sin ocultar fallos).
 */
export class PackageService {
  private packagesSnapshot: ReadonlyArray<WarehousePackage> = Object.freeze([]);
  private readonly listeners = new Set<PackageListener>();

  /**
   * Devuelve el snapshot inmutable actual sincronizado desde base de datos
   */
  public getSnapshot(): ReadonlyArray<WarehousePackage> {
    return this.packagesSnapshot;
  }

  /**
   * Permite suscribirse reactivamente a cambios de estado inmutables.
   * Devuelve función de limpieza (unsubscribe) para evitar fugas de memoria.
   */
  public subscribe(listener: PackageListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private commitSnapshot(nextList: ReadonlyArray<WarehousePackage>): ReadonlyArray<WarehousePackage> {
    this.packagesSnapshot = Object.freeze([...nextList]);
    this.listeners.forEach((listener) => listener(this.packagesSnapshot));
    return this.packagesSnapshot;
  }

  /**
   * Operación SELECT contra Supabase PostgreSQL (`public.warehouse_packages`)
   */
  public async fetchAllPackages(): Promise<ReadonlyArray<WarehousePackage>> {
    const { data, error } = await supabase
      .from('warehouse_packages')
      .select('*')
      .order('timestamp', { ascending: false });

    if (error) {
      console.error('[LogiTrack::PackageService] Error en SELECT warehouse_packages:', error.message);
      throw new Error(`Error al consultar paquetes en Supabase PostgreSQL: ${error.message}`);
    }

    const mapped = (data as WarehousePackageRow[]).map(mapRowToWarehousePackage);
    console.log(
      `[LogiTrack::PackageService] SELECT warehouse_packages completado (${mapped.length} paquetes activos en cinta).`
    );
    return this.commitSnapshot(mapped);
  }

  /**
   * Operación UPDATE reactiva e inmutable del estado de inspección (Tarea 3: INSPECTED | REJECTED | IN_TRANSIT)
   */
  public async updatePackageStatus(
    id: string,
    newStatus: PackageStatus,
    inspectorNotes?: string
  ): Promise<WarehousePackage> {
    if (!isValidUuidV4(id)) {
      throw new Error(`El identificador "${id}" no cumple el estándar criptográfico UUID v4.`);
    }

    const updatePayload: Record<string, unknown> = {
      status: newStatus,
      timestamp: new Date().toISOString()
    };

    if (typeof inspectorNotes === 'string') {
      updatePayload.inspector_notes = inspectorNotes;
    }

    const { data, error } = await supabase
      .from('warehouse_packages')
      .update(updatePayload)
      .eq('id', id)
      .select('*')
      .single();

    if (error || !data) {
      const msg = error?.message ?? 'No se encontró el paquete con el UUID especificado.';
      console.error('[LogiTrack::PackageService] Error en UPDATE warehouse_packages:', msg);
      throw new Error(`No se pudo actualizar el estado del paquete (${id}): ${msg}`);
    }

    const updatedPkg = mapRowToWarehousePackage(data as WarehousePackageRow);
    const nextList = this.packagesSnapshot.map((item) => (item.id === id ? updatedPkg : item));
    this.commitSnapshot(nextList);

    console.log(
      `[LogiTrack::PackageService] UPDATE estado completado -> Paquete ${updatedPkg.trackingCode} (${updatedPkg.id}) marcado como ${updatedPkg.status}`
    );
    void awsEmulatorService.mirrorSinglePackageMutation(
      updatedPkg,
      newStatus === 'REJECTED' ? 'PACKAGE_REJECTED' : 'PACKAGE_INSPECTED'
    );
    return updatedPkg;
  }

  /**
   * Operación INSERT en Supabase PostgreSQL generando UUID v4 criptográfico en cliente/servidor
   */
  public async createPackage(input: CreatePackageInput): Promise<WarehousePackage> {
    const normalizedTracking = input.trackingCode.trim().toUpperCase();
    if (!isValidTrackingCode(normalizedTracking)) {
      throw new Error(
        `El código de seguimiento "${normalizedTracking}" es inválido. Debe respetar el formato logístico LTK-XXXX-ES (ej. LTK-5912-ES).`
      );
    }

    if (!input.destinationHub || input.destinationHub.trim().length < 3) {
      throw new Error('El hub de destino es obligatorio (mínimo 3 caracteres).');
    }

    if (Number.isNaN(input.weightKg) || input.weightKg <= 0 || input.weightKg > 9999) {
      throw new Error('El peso del paquete debe ser un valor numérico positivo entre 0.01 kg y 9999 kg.');
    }

    const uuid = input.id && isValidUuidV4(input.id) ? input.id : generateUuidV4();

    const insertRow = {
      id: uuid,
      tracking_code: normalizedTracking,
      destination_hub: input.destinationHub.trim(),
      weight_kg: Number(input.weightKg.toFixed(2)),
      priority: input.priority,
      status: input.status ?? ('IN_TRANSIT' as PackageStatus),
      timestamp: new Date().toISOString(),
      aisle_bay: input.aisleBay?.trim() || 'CONVEYOR-C1 / S01',
      inspector_notes:
        input.inspectorNotes?.trim() || 'Recepción registrada en cinta transportadora principal'
    };

    const { data, error } = await supabase
      .from('warehouse_packages')
      .insert(insertRow)
      .select('*')
      .single();

    if (error || !data) {
      const msg = error?.message ?? 'Error desconocido al insertar paquete.';
      console.error('[LogiTrack::PackageService] Error en INSERT warehouse_packages:', msg);
      throw new Error(`Error al dar de alta el paquete ${normalizedTracking}: ${msg}`);
    }

    const createdPkg = mapRowToWarehousePackage(data as WarehousePackageRow);
    this.commitSnapshot([createdPkg, ...this.packagesSnapshot]);

    console.log(
      `[LogiTrack::PackageService] INSERT paquete completado -> ${createdPkg.trackingCode} [UUID v4: ${createdPkg.id}]`
    );
    void awsEmulatorService.mirrorSinglePackageMutation(createdPkg, 'PACKAGE_CREATED');
    return createdPkg;
  }

  /**
   * Operación DELETE en Supabase PostgreSQL por UUID v4
   */
  public async deletePackage(id: string): Promise<void> {
    if (!isValidUuidV4(id)) {
      throw new Error(`UUID v4 inválido para eliminación: "${id}".`);
    }

    const target = this.packagesSnapshot.find((p) => p.id === id);

    const { error } = await supabase.from('warehouse_packages').delete().eq('id', id);

    if (error) {
      console.error('[LogiTrack::PackageService] Error en DELETE warehouse_packages:', error.message);
      throw new Error(`No se pudo eliminar el paquete ${id}: ${error.message}`);
    }

    const nextList = this.packagesSnapshot.filter((item) => item.id !== id);
    this.commitSnapshot(nextList);

    console.log(
      `[LogiTrack::PackageService] DELETE paquete completado -> ${target?.trackingCode ?? id} eliminado de la cinta.`
    );
    void awsEmulatorService.publishSqsEvent({
      eventType: 'PACKAGE_DELETED',
      trackingCode: target?.trackingCode ?? 'UNKNOWN',
      packageId: id,
      detail: `Envío ${target?.trackingCode ?? id} retirado del registro activo y notificado al historial`
    });
  }

  /**
   * Filtrado declarativo puro e inmutable en memoria sobre los registros cargados de PostgreSQL (Tarea 2 y Tarea 5)
   */
  public filterPackages(
    source: ReadonlyArray<WarehousePackage>,
    searchQuery: string,
    priorityFilter: PriorityFilter,
    statusFilter: StatusFilter = 'ALL'
  ): ReadonlyArray<WarehousePackage> {
    const normalizedQuery = searchQuery.trim().toLowerCase();

    return Object.freeze(
      source.filter((pkg) => {
        const matchesPriority = priorityFilter === 'ALL' || pkg.priority === priorityFilter;
        const matchesStatus = statusFilter === 'ALL' || pkg.status === statusFilter;
        const matchesQuery =
          normalizedQuery.length === 0 ||
          pkg.trackingCode.toLowerCase().includes(normalizedQuery) ||
          pkg.destinationHub.toLowerCase().includes(normalizedQuery) ||
          pkg.id.toLowerCase().includes(normalizedQuery) ||
          pkg.aisleBay.toLowerCase().includes(normalizedQuery);

        return matchesPriority && matchesStatus && matchesQuery;
      })
    );
  }
}

export const packageService = new PackageService();
