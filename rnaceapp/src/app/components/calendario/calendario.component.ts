// src/app/components/calendario/calendario.component.ts
// ACTUALIZADO: Usa nuevas funciones del sistema de horarios fijos
import { CommonModule } from '@angular/common';
import { Component, OnInit, inject, signal, computed, afterNextRender, Injector } from '@angular/core';
import { Router, ActivatedRoute } from '@angular/router';
import { AuthService } from '../../core/auth.service';
import { ConfirmationService } from '../../shared/confirmation-modal/confirmation.service';
import { supabase } from '../../core/supabase.client';
import { CustomSelectComponent, SelectOption } from '../../shared/ui/custom-select/custom-select.component';
import { AuditService } from '../../core/audit.service';
import { enviarHuecoDisponibleUsuario, enviarPushUsuario } from '../../core/push-delivery';
import { formatearResultadoReservas, regenerarReservasFuturas } from '../../core/reservas-sync';
import { esMesAnterior } from '../../shared/utils/fecha-actual.util';

interface DiaCalendario {
  fecha: string;
  dia: number;
  diaSemana: number;
  esDelMes: boolean;
  esHoy: boolean;
  esPasado: boolean;
  esLaborable: boolean;
  esFestivo: boolean;
  tipoCierre?: 'festivo' | 'vacaciones' | null;
  mesAbierto: boolean;
  reservas: ReservaCalendario[];
}

interface ReservaCalendario {
  id: number;
  sesion_id: number;
  usuario_nombre: string;
  usuario_telefono: string;
  hora: string;
  modalidad: 'focus' | 'reducido';
  estado: string;
  es_propia: boolean;
  usuario_id: string; // ID único del usuario para seguimiento robusto
}

interface MesAgenda {
  anio: number;
  mes: number;
  abierto: boolean;
}

// Fila de vista_sesiones_disponibilidad usada en la vista de admin.
interface VistaSesionRow {
  sesion_id: number;
  hora: string;
  capacidad: number;
  plazas_ocupadas: number;
  cancelada: boolean;
}

// Grupo (sesión) de un día/hora/modalidad en la vista de admin.
// Incluye sesiones sin reservas y sesiones cerradas, para poder cerrar/reabrir.
interface GrupoSesion {
  sesion_id: number | null;
  hora: string;
  capacidad: number;
  plazas_ocupadas: number;
  cancelada: boolean;
  reservas: ReservaCalendario[];
}

interface ReservaDB {
  id: number;
  sesion_id: number;
  usuario_id: string;
  estado: string;
  sesiones:
  | {
    fecha: string;
    hora: string;
    modalidad: string;
  }
  | {
    fecha: string;
    hora: string;
    modalidad: string;
  }[]
  | null;
  usuario_nombre?: string;
  usuario_telefono?: string;
}

interface UsuarioDB {
  id: string;
  nombre: string;
  telefono: string;
}

interface ReservaDBLista {
  id: number;
  sesion_id: number;
  es_recuperacion: boolean;
  sesiones:
  | {
    fecha: string;
    hora: string;
    modalidad: string;
  }
  | {
    fecha: string;
    hora: string;
    modalidad: string;
  }[];
}

interface ReservaLista {
  id: number;
  sesion_id: number;
  fecha: string;
  hora: string;
  modalidad: 'focus' | 'reducido';
  dia_nombre: string;
  es_recuperacion: boolean;
  puede_cancelar: boolean;
}

interface ConflictoCierre {
  fecha: string;
  numReservas: number;
}

// Sesiones con disponibilidad para vista de cliente - Actualizado
interface SesionDia {
  id: number;
  hora: string;
  modalidad: 'focus' | 'reducido';
  capacidad: number;
  plazas_ocupadas: number;
  plazas_disponibles: number;
  tiene_reserva: boolean;     // El usuario ya tiene reserva aquí
  mi_reserva_id?: number;     // ID de la reserva si la tiene
  en_lista_espera: boolean;   // El usuario está en lista de espera
  fecha?: string;             // Fecha de la sesión (para modo cambio)
}

// Horario plantilla semanal
interface HorarioDisponible {
  id: number;
  dia_semana: number; // 1=Lun, 2=Mar, 3=Mié, 4=Jue, 5=Vie
  hora: string;
  modalidad: 'focus' | 'reducido';
  capacidad_maxima: number;
  activo: boolean;
}

// Respuesta del RPC eliminar_horario (db/eliminar_horario.sql). Con
// p_dry_run = true devuelve el impacto sin escribir nada; sin él, lo ejecutado.
interface AlumnoHorarioFijo {
  horario_fijo_id: number;
  usuario_id: string;
  nombre: string;
  activo: boolean;
}

interface ReservaAfectadaHorario {
  reserva_id: number;
  usuario_id: string;
  nombre: string;
  sesion_id: number;
  fecha: string;
  hora: string;
  es_recuperacion: boolean;
  es_futura: boolean; // solo estas pueden generar recuperación
}

interface EliminarHorarioResultado {
  ok: boolean;
  horario: HorarioDisponible | null;
  usuarios_fijos: AlumnoHorarioFijo[];
  reservas_afectadas: ReservaAfectadaHorario[];
  sesiones_canceladas: number;
  reservas_canceladas: number;
  recuperaciones_generadas: number;
  creditos_devueltos: number;
  horarios_fijos_borrados: number;
  mensaje: string;
}

// ...

@Component({
  standalone: true,
  selector: 'app-calendario',
  imports: [CommonModule, CustomSelectComponent],
  templateUrl: './calendario.component.html',
  styleUrls: ['./calendario.component.scss'],
})
export class CalendarioComponent implements OnInit {
  private auth = inject(AuthService);
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  private confirmation = inject(ConfirmationService);
  private audit = inject(AuditService);
  private injector = inject(Injector);

  // Estado
  cargando = signal(true);
  guardando = signal(false);
  error = signal<string | null>(null);
  mensajeExito = signal<string | null>(null);

  // Fecha actual del calendario
  anioActual = signal(new Date().getFullYear());
  mesActual = signal(new Date().getMonth() + 1);

  // Datos
  diasCalendario = signal<DiaCalendario[]>([]);
  // reservasLista eliminada ya que usaremos el calendario para todos
  mesAgenda = signal<MesAgenda | null>(null);
  festivosSeleccionados = signal<Set<string>>(new Set());
  festivosInicialesMap = signal<Map<string, string>>(new Map());

  // Modal confirmación cierre
  mostrarModalConfirmacion = signal(false);
  conflictosCierre = signal<ConflictoCierre[]>([]);
  tipoCierreSeleccionado = signal<'festivo' | 'vacaciones' | null>(null);
  mesYaEstabAbierto = signal(false); // Track if month was already open when editing

  // Usuario
  esAdmin = computed(() => this.auth.getRol() === 'admin');
  userId = computed(() => this.auth.userId());

  // Modo edición
  modoEdicion = signal(false);

  // Modal detalle día
  diaSeleccionado = signal<DiaCalendario | null>(null);
  sesionesDiaSeleccionado = signal<SesionDia[]>([]); // Para vista cliente

  // Nuevo estado para el flujo de dos pasos en admin
  pasoModalDetalle = signal<'tipo' | 'lista'>('tipo');
  tipoGrupoSeleccionado = signal<'focus' | 'reducido' | null>(null);

  // Tipo de grupo del usuario actual (para restricciones de cambio)
  tipoGrupoUsuario = signal<'focus' | 'reducido' | 'hibrido' | null>(null);

  // === MODO CAMBIO DE CITA ===
  modoCambio = signal(false);
  reservaACambiar = signal<{ id: number; sesion_id: number; hora: string; fecha: string; modalidad: string } | null>(null);
  sesionesDisponiblesCambio = signal<SesionDia[]>([]);
  cargandoCambio = signal(false);
  festivosCambio = signal<Set<string>>(new Set()); // Festivos del mes para mostrar bloqueados

  // Mini-calendario para cambio: día seleccionado dentro del cambio
  diaCambioSeleccionado = signal<string | null>(null);

  // === CANCELACIÓN ADMIN ===
  mostrarModalCancelarAdmin = signal(false);
  reservaACancelarAdmin = signal<ReservaCalendario | null>(null);
  cancelandoAdmin = signal(false);

  // === CERRAR / REABRIR GRUPO (ADMIN) ===
  // Sesiones del día para la modalidad seleccionada (incluye vacías y cerradas).
  sesionesDiaModalidad = signal<{ sesion_id: number; hora: string; capacidad: number; plazas_ocupadas: number; cancelada: boolean }[]>([]);
  mostrarModalCerrarGrupo = signal(false);
  grupoACerrar = signal<GrupoSesion | null>(null);
  cerrandoGrupo = signal(false);

  // === AGREGAR USUARIO A SESIÓN (ADMIN) ===
  mostrarModalAgregarUsuario = signal(false);
  sesionesDelDiaAdmin = signal<{ id: number; hora: string; modalidad: string; capacidad: number; ocupadas: number }[]>([]);
  usuariosDisponiblesParaAgregar = signal<{ id: string; nombre: string; telefono: string }[]>([]);
  sesionSeleccionadaParaAgregar = signal<number | null>(null);
  usuarioSeleccionadoParaAgregar = signal<string | null>(null);
  agregandoUsuario = signal(false);
  cargandoUsuariosAgregar = signal(false);

  // === RECLAMAR PLAZA DE LISTA DE ESPERA ===
  mostrarModalReclamarPlaza = signal(false);
  sesionReclamar = signal<{ id: number; fecha: string; hora: string; modalidad: string } | null>(null);
  misReservasParaCambio = signal<{ id: number; sesion_id: number; fecha: string; hora: string; modalidad: string }[]>([]);
  recuperacionesDisponibles = signal<{
    id: number;
    modalidad: string;
    mes_origen: number;
    anio_origen: number;
    mes_limite: number;
    anio_limite: number;
  }[]>([]);
  reclamandoPlaza = signal(false);
  opcionReclamarSeleccionada = signal<'cambiar' | 'recuperacion' | null>(null);
  reservaSeleccionadaParaCambio = signal<number | null>(null);
  recuperacionSeleccionada = signal<number | null>(null);
  // Mensajes y carga propios del modal "¡Plaza Disponible!". No se usa el toast
  // global de error: no tiene botón de cierre y no se limpia al cerrar el modal.
  avisoReclamar = signal<string | null>(null);
  cargandoReclamar = signal(false);
  errorCargaReclamar = signal(false);

  // === PANEL HORARIOS SEMANALES (ADMIN) ===
  panelHorariosExpandido = signal(false);
  horariosPlantilla = signal<HorarioDisponible[]>([]);
  cargandoHorarios = signal(false);
  guardandoHorario = signal(false);
  mostrarFormularioHorario = signal(false);
  horarioEditando = signal<HorarioDisponible | null>(null);
  formularioHorario = signal<{ dia_semana: number; hora: string; modalidad: 'focus' | 'reducido'; capacidad_maxima: number }>({
    dia_semana: 1,
    hora: '09:00',
    modalidad: 'focus',
    capacidad_maxima: 3
  });
  diasSemanaLabels = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes'];
  diaSeleccionadoHorarios = signal<number | null>(null);

  // Opciones para custom selects
  opcionesDias: SelectOption[] = [
    { value: 1, label: 'Lunes' },
    { value: 2, label: 'Martes' },
    { value: 3, label: 'Miércoles' },
    { value: 4, label: 'Jueves' },
    { value: 5, label: 'Viernes' }
  ];

  opcionesHoras: SelectOption[] = Array.from({ length: 24 }, (_, i) => ({
    value: i.toString().padStart(2, '0'),
    label: i.toString().padStart(2, '0')
  }));

  opcionesMinutos: SelectOption[] = ['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55'].map(m => ({
    value: m,
    label: m
  }));

  // Computed para extraer hora y minutos del formulario actual
  horaFormulario = computed(() => this.formularioHorario().hora.split(':')[0] || '09');
  minutosFormulario = computed(() => this.formularioHorario().hora.split(':')[1] || '00');

  // Computed: horarios agrupados por día
  horariosPorDia = computed(() => {
    const horarios = this.horariosPlantilla();
    const porDia: Map<number, HorarioDisponible[]> = new Map();

    // Inicializar días 1-5
    for (let i = 1; i <= 5; i++) {
      porDia.set(i, []);
    }

    // Agrupar horarios activos
    horarios.filter(h => h.activo).forEach(h => {
      const lista = porDia.get(h.dia_semana) || [];
      lista.push(h);
      porDia.set(h.dia_semana, lista);
    });

    // Ordenar por hora dentro de cada día
    porDia.forEach((lista, dia) => {
      porDia.set(dia, lista.sort((a, b) => a.hora.localeCompare(b.hora)));
    });

    return porDia;
  });

  // Computed: Mini-calendario de las reservas del usuario en el mismo mes
  semanasReclamarCalendario = computed(() => {
    const sesion = this.sesionReclamar();
    if (!sesion?.fecha) return [];

    // Agrupar por fecha: un día puede tener varias clases propias y todas deben
    // poder elegirse (el Map por fecha solo guardaba una). Se ignora una reserva
    // en la propia sesión objetivo: no debería existir, porque el modal no se
    // abre si ya tiene plaza en ella (abrirModalReclamarPlaza).
    const reservasPorFecha = new Map<string, { id: number; hora: string }[]>();
    for (const r of this.misReservasParaCambio()) {
      if (r.sesion_id === sesion.id) continue;
      const lista = reservasPorFecha.get(r.fecha) ?? [];
      lista.push({ id: r.id, hora: r.hora });
      reservasPorFecha.set(r.fecha, lista);
    }
    reservasPorFecha.forEach(lista => lista.sort((a, b) => a.hora.localeCompare(b.hora)));

    const fechaSesion = new Date(sesion.fecha + 'T12:00:00');
    const anio = fechaSesion.getFullYear();
    const mes = fechaSesion.getMonth();

    const primerDiaMes = new Date(anio, mes, 1);
    const ultimoDiaMes = new Date(anio, mes + 1, 0).getDate();

    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);

    type DiaCalendarioReclamar = {
      fecha: string;
      dia: number;
      reservas: { id: number; hora: string }[]; // clases propias elegibles (vacío si el día ya pasó)
      esPasado: boolean;
      esSesionTarget: boolean; // día de la plaza libre
    } | null;

    const semanas: DiaCalendarioReclamar[][] = [];
    let semanaActual: DiaCalendarioReclamar[] = [];

    // Get the weekday of the first day (0=Sun, 1=Mon, ... 6=Sat)
    // We need to find the first WEEKDAY of the month and its position
    let primerDiaSemanaOriginal = primerDiaMes.getDay();
    // Convert to Monday=0, Tue=1, ... Fri=4, Sat=5, Sun=6
    let primerDiaSemana = primerDiaSemanaOriginal === 0 ? 6 : primerDiaSemanaOriginal - 1;

    // If first day is weekend (Sat=5 or Sun=6), start fresh (no placeholders for first week)
    // Only add initial placeholders if first weekday falls after Monday
    if (primerDiaSemana < 5) { // First day is a weekday
      for (let i = 0; i < primerDiaSemana; i++) {
        semanaActual.push(null);
      }
    }

    for (let dia = 1; dia <= ultimoDiaMes; dia++) {
      const fecha = `${anio}-${(mes + 1).toString().padStart(2, '0')}-${dia.toString().padStart(2, '0')}`;
      const fechaDate = new Date(anio, mes, dia);
      let diaSemanaOriginal = fechaDate.getDay();
      // Convert: Mon=0, Tue=1, Wed=2, Thu=3, Fri=4
      let diaSemana = diaSemanaOriginal === 0 ? 6 : diaSemanaOriginal - 1;

      // Only process weekdays (Mon-Fri = 0-4)
      if (diaSemana >= 0 && diaSemana <= 4) {
        const esPasado = fechaDate < hoy;
        const esSesionTarget = sesion.fecha === fecha;

        semanaActual.push({
          fecha,
          dia,
          reservas: esPasado ? [] : (reservasPorFecha.get(fecha) ?? []),
          esPasado,
          esSesionTarget
        });

        // If it's Friday (4), close the week
        if (diaSemana === 4) {
          // Pad from the left if needed
          while (semanaActual.length < 5) {
            semanaActual.unshift(null);
          }
          semanas.push(semanaActual);
          semanaActual = [];
        }
      }
    }

    if (semanaActual.length > 0) {
      while (semanaActual.length < 5) {
        semanaActual.push(null);
      }
      semanas.push(semanaActual);
    }

    return semanas;
  });

  // Hay al menos una clase propia que se puede tocar en el mini-calendario del modal
  hayClaseCambiableReclamar = computed(() =>
    this.semanasReclamarCalendario().some(semana => semana.some(dia => !!dia && dia.reservas.length > 0))
  );

  // Hay algo con lo que reclamar la plaza (cambiar una clase o usar una recuperación)
  hayOpcionesReclamar = computed(() =>
    this.hayClaseCambiableReclamar() || this.recuperacionesDisponibles().length > 0
  );

  // Qué falta para poder pulsar "Reclamar Plaza" (null = nada). Se muestra en el pie
  // del modal y, junto con reclamandoPlaza, es lo único que deshabilita el botón.
  ayudaReclamarPlaza = computed<string | null>(() => {
    const opcion = this.opcionReclamarSeleccionada();
    if (!opcion) return 'Primero elige arriba cómo quieres reclamar la plaza.';
    if (opcion === 'cambiar' && !this.reservaSeleccionadaParaCambio()) {
      return 'Toca en el calendario la clase que quieres cambiar por esta.';
    }
    if (opcion === 'recuperacion' && !this.recuperacionSeleccionada()) {
      return 'Elige qué recuperación quieres usar.';
    }
    return null;
  });

  // Explica la celda combinada: ya tiene clase el mismo día de la plaza libre.
  // Solo cuenta clases que aún se pueden cambiar (empiezan en más de 1 hora).
  notaMismoDiaReclamar = computed<string | null>(() => {
    const sesion = this.sesionReclamar();
    if (!sesion) return null;
    const limite = Date.now() + 60 * 60 * 1000;
    const horas = this.misReservasParaCambio()
      .filter(r => r.fecha === sesion.fecha && r.sesion_id !== sesion.id)
      .filter(r => new Date(`${r.fecha}T${r.hora}:00`).getTime() > limite)
      .map(r => r.hora)
      .sort();
    if (horas.length === 0) return null;
    const dia = Number(sesion.fecha.slice(8, 10));
    return horas.length === 1
      ? `El día ${dia} ya tienes clase a las ${horas[0]}: tócala en el calendario si quieres cambiarla por la de las ${sesion.hora}.`
      : `El día ${dia} ya tienes clase a las ${horas.join(' y a las ')}: toca la hora que quieras cambiar por la de las ${sesion.hora}.`;
  });

  // Computed: Sesiones del día seleccionado en modo cambio
  sesionesCambioDia = computed(() => {
    const diaSelec = this.diaCambioSeleccionado();
    if (!diaSelec) return [];
    return this.sesionesDisponiblesCambio().filter(s => s.fecha === diaSelec);
  });

  // Computed: Días únicos con sesiones disponibles para cambio - estructurados por semanas
  diasConSesionesCambio = computed(() => {
    const sesiones = this.sesionesDisponiblesCambio();
    const festivos = this.festivosCambio();
    const diasMap = new Map<string, { fecha: string; tienePlazas: boolean; esMismodia: boolean; esFestivo: boolean }>();
    const reserva = this.reservaACambiar();

    // Primero añadir días con sesiones
    sesiones.forEach(s => {
      if (!s.fecha) return;
      const existing = diasMap.get(s.fecha);
      const tienePlazas = s.plazas_disponibles > 0 && !s.tiene_reserva;
      const esMismodia = reserva?.fecha === s.fecha;
      const esFestivo = festivos.has(s.fecha);

      if (!existing) {
        diasMap.set(s.fecha, { fecha: s.fecha, tienePlazas, esMismodia, esFestivo });
      } else if (tienePlazas && !existing.tienePlazas) {
        existing.tienePlazas = true;
      }
    });

    // Añadir festivos que no tienen sesiones (para mostrarlos bloqueados)
    festivos.forEach(fecha => {
      if (!diasMap.has(fecha)) {
        diasMap.set(fecha, { fecha, tienePlazas: false, esMismodia: false, esFestivo: true });
      }
    });

    return Array.from(diasMap.values()).sort((a, b) => a.fecha.localeCompare(b.fecha));
  });

  // Computed: Días agrupados por semanas para vista de calendario
  semanasCalendarioCambio = computed(() => {
    const reserva = this.reservaACambiar();
    if (!reserva?.fecha) return [];

    const fechaReserva = new Date(reserva.fecha + 'T12:00:00');
    const anio = fechaReserva.getFullYear();
    const mes = fechaReserva.getMonth();
    const festivos = this.festivosCambio();
    const diasConSesiones = this.diasConSesionesCambio();
    const sesionesMap = new Map(diasConSesiones.map(d => [d.fecha, d]));

    // Calcular el primer y último día del mes
    const primerDiaMes = new Date(anio, mes, 1);
    const ultimoDiaMes = new Date(anio, mes + 1, 0).getDate();

    // Para hoy (solo mostrar días desde hoy en adelante)
    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);

    const semanas: Array<Array<{ fecha: string; dia: number; diaSemana: number; tienePlazas: boolean; esMismodia: boolean; esFestivo: boolean; esPasado: boolean; esDelMes: boolean } | null>> = [];
    let semanaActual: Array<{ fecha: string; dia: number; diaSemana: number; tienePlazas: boolean; esMismodia: boolean; esFestivo: boolean; esPasado: boolean; esDelMes: boolean } | null> = [];

    // Get the weekday of the first day (0=Sun, 1=Mon, ... 6=Sat)
    // Convert to Monday=0, Tue=1, ... Fri=4, Sat=5, Sun=6
    let primerDiaSemanaOriginal = primerDiaMes.getDay();
    let primerDiaSemana = primerDiaSemanaOriginal === 0 ? 6 : primerDiaSemanaOriginal - 1;

    // If first day is weekend (Sat=5 or Sun=6), start fresh (no placeholders for first week)
    // Only add initial placeholders if first weekday falls after Monday
    if (primerDiaSemana < 5) { // First day is a weekday
      for (let i = 0; i < primerDiaSemana; i++) {
        semanaActual.push(null);
      }
    }

    // Añadir todos los días del mes
    for (let dia = 1; dia <= ultimoDiaMes; dia++) {
      const fecha = `${anio}-${(mes + 1).toString().padStart(2, '0')}-${dia.toString().padStart(2, '0')}`;
      const fechaDate = new Date(anio, mes, dia);
      let diaSemanaOriginal = fechaDate.getDay();
      // Convert: Mon=0, Tue=1, Wed=2, Thu=3, Fri=4
      let diaSemana = diaSemanaOriginal === 0 ? 6 : diaSemanaOriginal - 1;

      // Solo días laborables (Lun-Vie, es decir 0-4)
      if (diaSemana >= 0 && diaSemana <= 4) {
        const dataSesion = sesionesMap.get(fecha);
        const esPasado = fechaDate < hoy;
        const esFestivo = festivos.has(fecha);
        const esMismodia = reserva.fecha === fecha;

        semanaActual.push({
          fecha,
          dia,
          diaSemana,
          tienePlazas: dataSesion?.tienePlazas ?? false,
          esMismodia,
          esFestivo,
          esPasado,
          esDelMes: true
        });

        // Si es viernes (4), cerrar la semana
        if (diaSemana === 4) {
          // Pad from the left if needed
          while (semanaActual.length < 5) {
            semanaActual.unshift(null);
          }
          semanas.push(semanaActual);
          semanaActual = [];
        }
      }
    }

    // Añadir última semana si quedó incompleta
    if (semanaActual.length > 0) {
      while (semanaActual.length < 5) {
        semanaActual.push(null);
      }
      semanas.push(semanaActual);
    }

    return semanas;
  });

  // Sesiones filtradas: Solo muestra la sesión donde el cliente tiene su reserva
  sesionesFiltradasPorGrupo = computed(() => {
    const sesiones = this.sesionesDiaSeleccionado();

    // Si es admin, esta propiedad no debería usarse en la vista restringida
    if (this.esAdmin()) return sesiones;

    // Para clientes: mostrar SOLO la sesión donde tienen reserva
    const sesionesConReserva = sesiones.filter(s => s.tiene_reserva);
    console.log('Sesiones del cliente con reserva:', sesionesConReserva.length);

    return sesionesConReserva;
  });

  reservasDiaSeleccionadoOrdenadas = computed(() => {
    const dia = this.diaSeleccionado();
    const tipo = this.tipoGrupoSeleccionado();

    if (!dia) return [];

    let reservas = [...dia.reservas];

    // Si estamos en modo admin y hemos seleccionado un tipo, filtramos
    if (this.esAdmin() && tipo) {
      reservas = reservas.filter(r => r.modalidad === tipo);
    }

    return reservas.sort((a, b) => a.hora.localeCompare(b.hora));
  });

  reservasAgrupadasPorHora = computed(() => {
    const reservas = this.reservasDiaSeleccionadoOrdenadas();
    const grupos = new Map<string, ReservaCalendario[]>();

    reservas.forEach(r => {
      if (!grupos.has(r.hora)) {
        grupos.set(r.hora, []);
      }
      grupos.get(r.hora)!.push(r);
    });

    return Array.from(grupos.entries()).map(([hora, reservas]) => ({
      hora,
      reservas
    }));
  });

  // Vista admin paso 2: combina las sesiones del día/modalidad (incluidas las
  // vacías y las cerradas) con sus reservas, para poder cerrar/reabrir cada grupo.
  gruposSesionPorHora = computed<GrupoSesion[]>(() => {
    const reservasPorHora = new Map<string, ReservaCalendario[]>();
    this.reservasAgrupadasPorHora().forEach(g => reservasPorHora.set(g.hora, g.reservas));

    const sesiones = this.sesionesDiaModalidad();

    // Fallback: si aún no se cargaron las sesiones, agrupar solo por reservas.
    if (sesiones.length === 0) {
      return this.reservasAgrupadasPorHora().map(g => ({
        sesion_id: g.reservas[0]?.sesion_id ?? null,
        hora: g.hora,
        capacidad: 0,
        plazas_ocupadas: g.reservas.filter(r => r.estado !== 'en_espera').length,
        cancelada: false,
        reservas: g.reservas,
      }));
    }

    return sesiones.map(s => ({
      sesion_id: s.sesion_id,
      hora: s.hora,
      capacidad: s.capacidad,
      plazas_ocupadas: s.plazas_ocupadas,
      cancelada: s.cancelada,
      reservas: reservasPorHora.get(s.hora) ?? [],
    }));
  });

  // Computed
  nombreMes = computed(() => {
    const fecha = new Date(this.anioActual(), this.mesActual() - 1, 1);
    const nombreMes = fecha.toLocaleDateString('es-ES', { month: 'long' });
    const anio = this.anioActual();
    return `${nombreMes} ${anio}`;
  });

  mesEstaAbierto = computed(() => this.mesAgenda()?.abierto ?? false);

  // Solo mostrar lunes a viernes (diaSemana 0-4)
  diasCalendarioLaborables = computed(() => {
    return this.diasCalendario().filter((dia) => dia.diaSemana >= 0 && dia.diaSemana <= 4);
  });

  // Empezamos por Lunes (Lun, Mar, Mié, Jue, Vie)
  diasSemana = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie'];

  totalReservas = computed(() => {
    return this.diasCalendario().reduce((total, dia) => total + dia.reservas.length, 0);
  });

  reservasPorModalidad = computed(() => {
    let focus = 0;
    let reducido = 0;

    this.diasCalendario().forEach((dia) => {
      dia.reservas.forEach((r) => {
        if (r.modalidad === 'focus') focus++;
        else reducido++;
      });
    });

    return { focus, reducido };
  });

  // Variable para almacenar las reservas del usuario en el día actual
  misReservasDelDia = signal<{ id: number; sesion_id: number; hora: string }[]>([]);

  async onClickDia(dia: DiaCalendario) {
    if (this.modoEdicion()) {
      this.toggleFestivo(dia);
      return;
    }
    // Block past days for everyone
    if (dia.esPasado) return;
    if (this.esAdmin()) {
      // Abrir el detalle también en días sin reservas (laborables, del mes y no
      // festivos) para poder cerrar grupos vacíos.
      if (dia.reservas.length > 0 || (dia.esDelMes && dia.esLaborable && !dia.esFestivo)) {
        this.pasoModalDetalle.set('tipo');
        this.tipoGrupoSeleccionado.set(null);
        this.sesionesDiaModalidad.set([]);
        this.diaSeleccionado.set(dia);
      }
      return;
    }
    if (dia.esDelMes && dia.esLaborable && !dia.esFestivo) {
      this.diaSeleccionado.set(dia);
      await this.cargarSesionesDia(dia.fecha);
    }
  }

  async seleccionarTipoGrupo(tipo: 'focus' | 'reducido') {
    this.tipoGrupoSeleccionado.set(tipo);
    this.pasoModalDetalle.set('lista');
    const dia = this.diaSeleccionado();
    if (dia) await this.cargarSesionesDiaModalidadAdmin(dia.fecha, tipo);
  }

  // Carga todas las sesiones del día para una modalidad (incluidas vacías y
  // cerradas) desde la vista de disponibilidad. Solo uso admin.
  private async cargarSesionesDiaModalidadAdmin(fecha: string, modalidad: 'focus' | 'reducido') {
    try {
      const { data, error } = await supabase()
        .from('vista_sesiones_disponibilidad')
        .select('sesion_id, hora, capacidad, plazas_ocupadas, cancelada')
        .eq('fecha', fecha)
        .eq('modalidad', modalidad)
        .order('hora');
      if (error) throw error;
      this.sesionesDiaModalidad.set(((data || []) as VistaSesionRow[]).map((s) => ({
        sesion_id: s.sesion_id,
        hora: s.hora.slice(0, 5),
        capacidad: s.capacidad,
        plazas_ocupadas: s.plazas_ocupadas,
        cancelada: !!s.cancelada,
      })));
    } catch (e) {
      console.warn('Error cargando sesiones del día (admin):', e);
      this.sesionesDiaModalidad.set([]);
    }
  }

  volverASeleccionTipo() {
    this.pasoModalDetalle.set('tipo');
    this.tipoGrupoSeleccionado.set(null);
  }

  // Método para verificar si el usuario puede cambiar a una sesión de cierta modalidad
  puedeCambiarA(modalidadSesion: 'focus' | 'reducido'): boolean {
    const tipo = this.tipoGrupoUsuario();
    // Los híbridos pueden cambiar a cualquier modalidad
    if (tipo === 'hibrido') return true;
    // Focus solo puede cambiar a Focus, Reducido solo a Reducido
    return tipo === modalidadSesion;
  }

  async cargarSesionesDia(fecha: string) {
    const uid = this.userId();
    if (!uid) return;

    // Verificar si el día es festivo - no cargar sesiones de días cerrados
    try {
      const { data: festivoData } = await supabase()
        .from('festivos')
        .select('fecha')
        .eq('fecha', fecha)
        .maybeSingle();
      if (festivoData) {
        this.sesionesDiaSeleccionado.set([]);
        this.misReservasDelDia.set([]);
        return;
      }
    } catch (err) {
      console.warn('Error verificando festivo:', err);
    }

    this.cargando.set(true);
    try {
      // Asegurar que tenemos el tipo de grupo cargado
      if (!this.tipoGrupoUsuario()) {
        try {
          const { data: planData } = await supabase()
            .from('plan_usuario')
            .select('tipo_grupo')
            .eq('usuario_id', uid)
            .maybeSingle();
          if (planData?.tipo_grupo) {
            console.log('Cargando tipo grupo en dialogo:', planData.tipo_grupo);
            this.tipoGrupoUsuario.set(planData.tipo_grupo.toLowerCase() as 'focus' | 'reducido' | 'hibrido');
          }
        } catch (e) {
          console.error('Error cargando plan en dialogo:', e);
        }
      }

      const { data: sesiones, error } = await supabase()
        .from('sesiones').select('*').eq('fecha', fecha).eq('cancelada', false).order('hora');
      if (error) throw error;
      if (!sesiones || sesiones.length === 0) {
        this.sesionesDiaSeleccionado.set([]);
        this.misReservasDelDia.set([]);
        return;
      }

      // Filtrar sesiones huérfanas: solo mostrar las que corresponden a un horario activo
      const { data: horariosActivos } = await supabase()
        .from('horarios_disponibles')
        .select('hora, modalidad, dia_semana')
        .eq('activo', true);

      const fechaObj = new Date(fecha + 'T12:00:00');
      let diaSemanaFecha = fechaObj.getDay();
      if (diaSemanaFecha === 0) diaSemanaFecha = 7;

      const sesionesValidas = (horariosActivos && horariosActivos.length > 0)
        ? sesiones.filter(s => horariosActivos.some(h =>
          h.hora.slice(0, 5) === s.hora.slice(0, 5) &&
          h.modalidad === s.modalidad &&
          h.dia_semana === diaSemanaFecha
        ))
        : sesiones;

      if (sesionesValidas.length === 0) {
        this.sesionesDiaSeleccionado.set([]);
        this.misReservasDelDia.set([]);
        return;
      }

      const { data: espera } = await supabase().from('lista_espera').select('sesion_id').eq('usuario_id', uid).in('sesion_id', sesionesValidas.map(s => s.id));
      const esperaSet = new Set(espera?.map(e => e.sesion_id) || []);
      const { data: reservas } = await supabase().from('reservas').select('id, sesion_id, estado').eq('usuario_id', uid).eq('estado', 'activa').in('sesion_id', sesionesValidas.map(s => s.id));

      const reservasMap = new Map();
      const misReservas: { id: number; sesion_id: number; hora: string }[] = [];
      if (reservas) {
        reservas.forEach(r => {
          reservasMap.set(r.sesion_id, r.id);
          const s = sesionesValidas.find(ses => ses.id === r.sesion_id);
          if (s) misReservas.push({ id: r.id, sesion_id: r.sesion_id, hora: s.hora.slice(0, 5) });
        });
      }
      this.misReservasDelDia.set(misReservas);

      const sesionesDia = sesionesValidas.map(s => ({
        id: s.id, hora: s.hora.slice(0, 5), modalidad: s.modalidad, capacidad: s.capacidad,
        plazas_ocupadas: 0, plazas_disponibles: 0,
        tiene_reserva: reservasMap.has(s.id), mi_reserva_id: reservasMap.get(s.id), en_lista_espera: esperaSet.has(s.id)
      }));

      const { data: disponibilidad } = await supabase().from('vista_sesiones_disponibilidad').select('sesion_id, plazas_ocupadas, plazas_disponibles').in('sesion_id', sesionesValidas.map(s => s.id));
      if (disponibilidad) {
        const dispMap = new Map(disponibilidad.map(d => [d.sesion_id, d]));
        sesionesDia.forEach(s => {
          const d = dispMap.get(s.id);
          if (d) { s.plazas_ocupadas = d.plazas_ocupadas; s.plazas_disponibles = d.plazas_disponibles; }
        });
      }
      this.sesionesDiaSeleccionado.set(sesionesDia);
    } catch (err) { console.error(err); } finally { this.cargando.set(false); }
  }

  async cambiarTurno(reservaId: number, nuevaSesionId: number) {
    const uid = this.userId();
    if (!uid) return;
    if (!await this.confirmation.confirm({
      titulo: 'Cambiar turno',
      mensaje: '¿Seguro que quieres cambiar tu clase a este nuevo horario?',
      tipo: 'info',
      textoConfirmar: 'Cambiar'
    })) return;
    this.guardando.set(true);

    try {
      const { data, error } = await supabase().rpc('cambiar_turno', { p_usuario_id: uid, p_reserva_id: reservaId, p_nueva_sesion_id: nuevaSesionId });
      if (error) throw error;

      if (data && data[0]?.ok) {
        // Cerrar el modal de cambio y el modal del día
        this.modoCambio.set(false);
        this.reservaACambiar.set(null);
        this.diaSeleccionado.set(null);

        // Recargar calendario primero
        await this.cargarCalendario();

        // Mostrar mensaje de éxito (después de recargar para que no sea borrado)
        this.mensajeExito.set(data[0].mensaje || '¡Clase cambiada correctamente!');

        // Auto-descartar después de 4 segundos
        setTimeout(() => this.mensajeExito.set(null), 4000);

        // NOTIFICAR LISTA DE ESPERA si se liberó un hueco en la sesión anterior
        let usersToNotify = data[0].usuarios_notificados;
        if (typeof usersToNotify === 'string') {
          usersToNotify = usersToNotify.replace(/[{}]/g, '').split(',').map((s: string) => s.trim()).filter(Boolean);
        }
        if (usersToNotify?.length > 0) {
          for (const uid of usersToNotify) {
            try {
              await enviarHuecoDisponibleUsuario(
                {
                  usuario_id: uid,
                  data: {
                    modalidad: data[0].modalidad_anterior || '',
                    fecha: data[0].fecha_anterior ? data[0].fecha_anterior.split('-').reverse().join('/') : '',
                    hora: data[0].hora_anterior || '',
                    url: `/calendario?sesion=${data[0].sesion_anterior_id}`
                  }
                },
                `hueco_disponible cambio turno ${uid}`,
              );
            } catch (pushErr) {
              console.warn('[Push] Error enviando push hueco_disponible (cambio turno):', pushErr);
            }
          }
        }
      } else { this.error.set(data?.[0]?.mensaje || 'No se pudo cambiar.'); }
    } catch (err: any) { this.error.set(err.message || 'Error.'); } finally { this.guardando.set(false); }
  }

  async apuntarseListaEspera(sesionId: number) {
    const uid = this.userId();
    if (!uid) return;
    this.guardando.set(true);
    try {
      const { data, error } = await supabase().rpc('apuntarse_lista_espera', { p_usuario_id: uid, p_sesion_id: sesionId });
      if (error) throw error;
      if (data && data[0]?.ok) {
        this.mensajeExito.set(data[0].mensaje || '✅ Te has apuntado a la lista de espera. Te avisaremos si hay hueco.');
        setTimeout(() => this.mensajeExito.set(null), 4000);
        const dia = this.diaSeleccionado();
        if (dia) await this.cargarSesionesDia(dia.fecha);
      } else { this.error.set(data?.[0]?.mensaje || 'Error al apuntarse a la lista de espera.'); }
    } catch (err: any) { this.error.set(err.message); } finally { this.guardando.set(false); }
  }

  async salirListaEspera(sesionId: number) {
    const uid = this.userId();
    if (!uid) return;
    this.guardando.set(true);
    try {
      const { data, error } = await supabase().rpc('quitar_lista_espera', { p_usuario_id: uid, p_sesion_id: sesionId });
      if (error) throw error;
      if (data && data[0]?.ok) {
        this.mensajeExito.set(data[0].mensaje || '✅ Te has quitado de la lista de espera.');
        setTimeout(() => this.mensajeExito.set(null), 4000);
        const dia = this.diaSeleccionado();
        if (dia) await this.cargarSesionesDia(dia.fecha);
      } else { this.error.set(data?.[0]?.mensaje || 'Error al salir de la lista de espera.'); }
    } catch (err: any) { this.error.set(err.message); } finally { this.guardando.set(false); }
  }

  ngOnInit() {
    this.cargarCalendario().then(async () => {
      // Cargar tipo de grupo del usuario (para restricciones de cambio)
      if (!this.esAdmin()) {
        const uid = this.userId();
        if (uid) {
          try {
            const { data } = await supabase()
              .from('plan_usuario')
              .select('tipo_grupo')
              .eq('usuario_id', uid)
              .maybeSingle();
            if (data?.tipo_grupo) {
              this.tipoGrupoUsuario.set(data.tipo_grupo.toLowerCase() as 'focus' | 'reducido' | 'hibrido');
            }
          } catch (err) {
            console.warn('Error cargando tipo de grupo:', err);
          }
        }
      }

      // Verificar si hay una sesión específica para abrir (desde notificación)
      this.route.queryParams.subscribe(async params => {
        const sesionId = params['sesion'];
        if (sesionId) {
          await this.abrirDiaDeSesion(Number(sesionId));
        }
      });
    });
  }

  async abrirDiaDeSesion(sesionId: number) {
    if (!Number.isInteger(sesionId) || sesionId <= 0) {
      this.avisar('Aviso sin clase', 'Este aviso no indica a qué clase se refiere. Busca la clase en el calendario.');
      return;
    }
    try {
      // Obtener detalles de la sesión
      const { data: sesion, error } = await supabase()
        .from('sesiones')
        .select('id, fecha, hora, modalidad')
        .eq('id', sesionId)
        .single();

      if (error || !sesion) {
        console.warn('[Calendario] No se pudo abrir la sesión del aviso', sesionId, error);
        if (!error || error.code === 'PGRST116') {
          this.avisar('Clase no encontrada', 'No encontramos la clase de este aviso. Puede que se haya eliminado del calendario.');
        } else {
          this.avisar('No se ha podido abrir la clase', 'Comprueba tu conexión y vuelve a abrir el aviso.');
        }
        return;
      }

      const fechaSesion = sesion.fecha;
      const fechaDate = new Date(fechaSesion);

      // Si la sesión es de otro mes, cambiar mes
      const anioSesion = fechaDate.getFullYear();
      const mesSesion = fechaDate.getMonth() + 1;

      if (anioSesion !== this.anioActual() || mesSesion !== this.mesActual()) {
        this.anioActual.set(anioSesion);
        this.mesActual.set(mesSesion);
        await this.cargarCalendario();
      }

      // Si es cliente (no admin), abrir el modal de reclamar plaza
      if (!this.esAdmin()) {
        await this.abrirModalReclamarPlaza(sesion);
      } else {
        // Para admin, solo abrir el día
        const diaEncontrado = this.diasCalendario().find(d => d.fecha === fechaSesion);
        if (diaEncontrado) {
          await this.onClickDia(diaEncontrado);
        }
      }
    } catch (err) {
      console.warn('Error al intentar abrir sesión directa:', err);
      this.avisar('No se ha podido abrir la clase', 'Comprueba tu conexión y vuelve a abrir el aviso.');
    }
  }

  async abrirModalReclamarPlaza(sesion: { id: number; fecha: string; hora: string; modalidad: string }, reintento = false) {
    const uid = this.userId();
    if (!uid) {
      // authGuard garantiza usuario; solo falta si la sesión se cerró a mitad (AuthService ya lleva a /login)
      console.warn('[Calendario] Reclamar plaza sin usuario');
      return;
    }

    // ¿Ya tiene plaza en esta clase? ¿Sigue libre? (en paralelo; si la segunda consulta
    // falla, se abre el modal como hasta ahora y decide el RPC)
    const [reservaExistente, noDisponible] = await Promise.all([
      this.obtenerReservaActivaUsuario(sesion.id, uid),
      this.motivoPlazaNoDisponible(sesion),
    ]);

    // Desde "Reintentar": si la alumna cerró el modal mientras tanto (o ya es el de otra
    // clase), no se reabre ni se toca.
    if (reintento && (!this.mostrarModalReclamarPlaza() || this.sesionReclamar()?.id !== sesion.id)) return;

    if (reservaExistente) {
      this.cerrarModalReclamarPlaza(); // por si se llega desde "Reintentar" con el modal abierto
      this.mensajeExito.set('Ya tienes plaza reservada en esta clase.');
      setTimeout(() => this.mensajeExito.set(null), 4000);
      return;
    }

    if (noDisponible) {
      this.cerrarModalReclamarPlaza(); // ídem: que el diálogo no quede sobre un modal viejo
      this.avisar(noDisponible.titulo, noDisponible.mensaje);
      return;
    }

    this.sesionReclamar.set({
      id: sesion.id,
      fecha: sesion.fecha,
      hora: sesion.hora.slice(0, 5),
      modalidad: sesion.modalidad
    });
    // Vaciar lo de una apertura anterior y mostrar "Cargando tus opciones…" hasta tener
    // los datos (antes se veía un instante "No tienes reservas para cambiar…").
    this.misReservasParaCambio.set([]);
    this.recuperacionesDisponibles.set([]);
    this.avisoReclamar.set(null);
    this.errorCargaReclamar.set(false);
    this.cargandoReclamar.set(true);
    this.mostrarModalReclamarPlaza.set(true);
    this.opcionReclamarSeleccionada.set(null);
    this.reservaSeleccionadaParaCambio.set(null);
    this.recuperacionSeleccionada.set(null);

    try {
      // Cargar reservas futuras del usuario para posible cambio
      const hoy = new Date().toISOString().split('T')[0];
      const { data: reservas, error: reservasError } = await supabase()
        .from('reservas')
        .select('id, sesion_id, sesiones(fecha, hora, modalidad)')
        .eq('usuario_id', uid)
        .eq('estado', 'activa')
        .gte('sesiones.fecha', hoy);

      if (reservasError) {
        // Se siguen cargando las recuperaciones: podrá usar esa opción y reintentar.
        console.warn('Error cargando reservas para reclamar plaza:', reservasError);
        this.errorCargaReclamar.set(true);
      }

      const reservasMapeadas = (reservas || [])
        .filter((r: any) => r.sesiones)
        .map((r: any) => {
          const s = Array.isArray(r.sesiones) ? r.sesiones[0] : r.sesiones;
          return {
            id: r.id,
            sesion_id: r.sesion_id,
            fecha: s.fecha,
            hora: s.hora.slice(0, 5),
            modalidad: s.modalidad
          };
        })
        // Filtrar solo reservas del mismo mes que la sesión objetivo
        .filter((r: any) => {
          const fechaSesion = new Date(sesion.fecha + 'T12:00:00');
          const fechaReserva = new Date(r.fecha + 'T12:00:00');
          return fechaSesion.getMonth() === fechaReserva.getMonth() &&
            fechaSesion.getFullYear() === fechaReserva.getFullYear();
        })
        .sort((a: any, b: any) => a.fecha.localeCompare(b.fecha));

      this.misReservasParaCambio.set(reservasMapeadas);

      // Cargar recuperaciones disponibles del usuario
      // Usamos el MES DE LA SESIÓN TARGET, no el mes actual
      const fechaSesionTarget = new Date(sesion.fecha + 'T12:00:00');
      const mesSesion = fechaSesionTarget.getMonth() + 1;
      const anioSesion = fechaSesionTarget.getFullYear();

      const { data: recuperaciones, error: recuperacionesError } = await supabase()
        .rpc('obtener_recuperaciones_usuario', { p_usuario_id: uid });

      if (recuperacionesError) {
        console.warn('Error cargando recuperaciones para reclamar plaza:', recuperacionesError);
        this.errorCargaReclamar.set(true);
      }

      // Filtrar recuperaciones válidas para el MES DE LA SESIÓN TARGET
      const recupValidas = (recuperaciones || []).filter((rec: any) => {
        if (rec.modalidad !== sesion.modalidad && rec.modalidad !== 'hibrido') return false;

        // 1. No debe ser futura respecto al mes de la sesión
        if (anioSesion < rec.anio_origen) return false;
        if (anioSesion === rec.anio_origen && mesSesion < rec.mes_origen) return false;

        // 2. No debe estar caducada respecto al mes de la sesión
        if (anioSesion > rec.anio_limite) return false;
        if (anioSesion === rec.anio_limite && mesSesion > rec.mes_limite) return false;

        return true;
      });

      this.recuperacionesDisponibles.set(recupValidas);

    } catch (err) {
      console.error('Error cargando datos para reclamar plaza:', err);
      this.errorCargaReclamar.set(true);
    } finally {
      this.cargandoReclamar.set(false);
    }
  }

  // Botón "Reintentar" del aviso de error de carga del modal
  reintentarCargaReclamar() {
    const sesion = this.sesionReclamar();
    // Sin usuario abrirModalReclamarPlaza sale sin cargar; si ya está cargando, no se solapan cargas
    if (!sesion || !this.userId() || this.cargandoReclamar()) return;
    // Respuesta inmediata: "Cargando tus opciones…" en lugar del aviso mientras se vuelve a comprobar
    this.errorCargaReclamar.set(false);
    this.cargandoReclamar.set(true);
    void this.abrirModalReclamarPlaza(sesion, true);
  }

  // Elegir una clase en el mini-calendario del modal (borra el aviso anterior)
  seleccionarReservaReclamar(reservaId: number) {
    this.reservaSeleccionadaParaCambio.set(reservaId);
    this.avisoReclamar.set(null);
  }

  // Error del modal "¡Plaza Disponible!": dentro del modal si sigue abierto; si la alumna
  // lo cerró (X o fuera) mientras se reclamaba, en el aviso rojo de siempre.
  private mostrarErrorReclamar(mensaje: string): void {
    if (this.mostrarModalReclamarPlaza()) this.avisoReclamar.set(mensaje);
    else this.error.set(mensaje);
  }

  /** Mismo criterio que los RPC, solo para avisar antes; si la consulta falla decide el RPC, como hoy. */
  private async motivoPlazaNoDisponible(sesion: { id: number; fecha: string; hora: string }): Promise<{ titulo: string; mensaje: string } | null> {
    if (!this.esSesionFutura(sesion.fecha, sesion.hora)) {
      return { titulo: 'Clase ya empezada', mensaje: 'Esta clase ya ha empezado o ya ha pasado, así que no se puede reclamar la plaza.' };
    }
    try {
      const { data, error } = await supabase()
        .from('vista_sesiones_disponibilidad')
        .select('plazas_disponibles, cancelada')
        .eq('sesion_id', sesion.id)
        .maybeSingle();
      if (error || !data) return null;
      if (data.cancelada) {
        return { titulo: 'Clase cancelada', mensaje: 'Esta clase se ha cancelado, así que no se puede reclamar la plaza.' };
      }
      if (typeof data.plazas_disponibles === 'number' && data.plazas_disponibles <= 0) {
        return { titulo: 'Plaza ya ocupada', mensaje: 'Esta plaza ya está ocupada: la clase está completa en este momento.' };
      }
      return null;
    } catch {
      return null;
    }
  }

  // Aviso de un solo botón (diálogo global, por encima del modal; patrón de cancelarReservaDesdeModal)
  private avisar(titulo: string, mensaje: string): void {
    void this.confirmation.confirm({ titulo, mensaje, tipo: 'warning', textoConfirmar: 'Entendido', textoCancelar: '' });
  }

  cerrarModalReclamarPlaza() {
    this.mostrarModalReclamarPlaza.set(false);
    this.sesionReclamar.set(null);
    this.misReservasParaCambio.set([]);
    this.recuperacionesDisponibles.set([]);
    this.opcionReclamarSeleccionada.set(null);
    this.reservaSeleccionadaParaCambio.set(null);
    this.recuperacionSeleccionada.set(null);
    this.avisoReclamar.set(null);
    this.errorCargaReclamar.set(false);
    this.cargandoReclamar.set(false);
  }

  seleccionarOpcionReclamar(opcion: 'cambiar' | 'recuperacion') {
    this.opcionReclamarSeleccionada.set(opcion);
    this.avisoReclamar.set(null);

    if (opcion === 'cambiar') {
      this.recuperacionSeleccionada.set(null);
      // En móviles bajos la nota y el pie empujan las últimas semanas fuera de la vista:
      // llevar a la vista la primera clase que se puede tocar (o el día de la plaza).
      // 'center' y no 'nearest': la vista entra con fadeIn (translateY -8px) y con
      // 'nearest' la celda quedaba recortada unos píxeles al acabar la animación.
      afterNextRender(() => {
        const modal = document.querySelector('.modal-reclamar-plaza');
        const destino = modal?.querySelector('.mini-calendario-grid .dia-reserva')
          ?? modal?.querySelector('.mini-calendario-grid .dia-target');
        destino?.scrollIntoView({ block: 'center' });
      }, { injector: this.injector });
      return;
    }

    this.reservaSeleccionadaParaCambio.set(null);
    const primeraRecuperacion = this.recuperacionesDisponibles()[0];
    this.recuperacionSeleccionada.set(primeraRecuperacion?.id ?? null);
  }

  async confirmarReclamarPlaza() {
    if (this.reclamandoPlaza()) return;

    const sesion = this.sesionReclamar();
    const opcion = this.opcionReclamarSeleccionada();
    const uid = this.userId();
    // La selección se lee antes del primer await: la X y el fondo siguen cerrando el modal
    // durante "Reclamando…" y cerrarModalReclamarPlaza la vacía.
    const reservaId = this.reservaSeleccionadaParaCambio();
    const reservaParaCambio = this.misReservasParaCambio().find(r => r.id === reservaId);
    const recuperacionId = this.recuperacionSeleccionada();

    if (!sesion || !opcion || !uid) {
      this.mostrarErrorReclamar('Primero elige arriba cómo quieres reclamar la plaza.');
      return;
    }

    this.reclamandoPlaza.set(true);
    this.error.set(null);
    this.avisoReclamar.set(null);

    try {
      let plazaReclamada = false;
      const reservaExistente = await this.obtenerReservaActivaUsuario(sesion.id, uid);

      if (reservaExistente) {
        plazaReclamada = true;
        this.mensajeExito.set('Ya tienes plaza reservada en esta clase.');
        setTimeout(() => this.mensajeExito.set(null), 4000);
        this.cerrarModalReclamarPlaza();
        await this.cargarCalendario();
      } else if (opcion === 'cambiar') {

        if (!reservaId) {
          this.mostrarErrorReclamar('Toca en el calendario la clase que quieres cambiar por esta.');
          return;
        }

        // VALIDACIÓN LOCAL: Verificar si falta menos de 1 hora
        if (reservaParaCambio) {
          const fechaHoraReserva = new Date(`${reservaParaCambio.fecha}T${reservaParaCambio.hora}:00`);
          const ahora = new Date();
          const diferenciaMs = fechaHoraReserva.getTime() - ahora.getTime();
          const unaHoraMs = 60 * 60 * 1000;

          if (diferenciaMs < unaHoraMs) {
            this.mostrarErrorReclamar('No puedes cambiar una clase que ya ha empezado o que empieza en menos de 1 hora.');
            return;
          }
        }

        // Usar la función cambiar_turno existente
        const { data, error } = await supabase().rpc('cambiar_turno', {
          p_usuario_id: uid,
          p_reserva_id: reservaId,
          p_nueva_sesion_id: sesion.id
        });

        if (error) throw error;
        if (data && data[0]?.ok) {
          plazaReclamada = true;
          const sesionAnteriorId = data[0].sesion_anterior_id || reservaParaCambio?.sesion_id;
          // Auditoría (mismo tipo que el flujo normal, confirmarCambioTurno), marcada como reclamo desde aviso
          this.audit.registrarCambio(
            'cliente_cambio_turno',
            uid,
            this.auth.usuario()?.nombre || 'Cliente',
            `Plaza reclamada desde aviso (cambio de turno): de ${reservaParaCambio?.hora ?? ''} ${reservaParaCambio?.modalidad ?? ''} (${reservaParaCambio ? reservaParaCambio.fecha.split('-').reverse().join('/') : ''}) a ${sesion.hora} ${sesion.modalidad} (${sesion.fecha.split('-').reverse().join('/')})`,
            { origen: 'reclamar_plaza', reserva_id: reservaId, sesion_anterior_id: sesionAnteriorId ?? null, sesion_nueva_id: sesion.id, fecha_nueva: sesion.fecha, hora: sesion.hora, modalidad: sesion.modalidad }
          );
          this.cerrarModalReclamarPlaza();
          await this.cargarCalendario();
          this.mensajeExito.set('¡Plaza reclamada! Tu reserva ha sido cambiada.');
          setTimeout(() => this.mensajeExito.set(null), 4000);

          // NOTIFICAR LISTA DE ESPERA si se liberó un hueco en la sesión anterior
          let usersToNotify = data[0].usuarios_notificados;
          if (typeof usersToNotify === 'string') {
            usersToNotify = usersToNotify.replace(/[{}]/g, '').split(',').map((s: string) => s.trim()).filter(Boolean);
          }
          if (usersToNotify?.length > 0) {
            for (const uid of usersToNotify) {
              try {
                await enviarHuecoDisponibleUsuario(
                  {
                    usuario_id: uid,
                    data: {
                      modalidad: data[0].modalidad_anterior || reservaParaCambio?.modalidad || '',
                      fecha: (data[0].fecha_anterior || reservaParaCambio?.fecha || '').split('-').reverse().join('/'),
                      hora: data[0].hora_anterior || reservaParaCambio?.hora || '',
                      url: sesionAnteriorId ? `/calendario?sesion=${sesionAnteriorId}` : '/calendario'
                    }
                  },
                  `hueco_disponible reclamar plaza ${uid}`,
                );
              } catch (pushErr) {
                console.warn('[Push] Error enviando push hueco_disponible (reclamar plaza):', pushErr);
              }
            }
          }
        } else {
          this.mostrarErrorReclamar(data?.[0]?.mensaje || 'Error al cambiar la reserva');
        }
      } else if (opcion === 'recuperacion') {
        if (!recuperacionId) {
          this.mostrarErrorReclamar('Elige qué recuperación quieres usar.');
          return;
        }

        // Usar la función usar_recuperacion existente
        // Nota: La función auto-selecciona la recuperación más antigua válida
        const { data, error } = await supabase().rpc('usar_recuperacion', {
          p_usuario_id: uid,
          p_sesion_id: sesion.id
        });

        if (error) throw error;
        if (data && data[0]?.ok) {
          plazaReclamada = true;
          this.audit.registrarCambio(
            'cliente_usa_recuperacion',
            uid,
            this.auth.usuario()?.nombre || 'Cliente',
            `Plaza reclamada desde aviso con recuperación: ${sesion.hora} ${sesion.modalidad} (${sesion.fecha.split('-').reverse().join('/')})`,
            { origen: 'reclamar_plaza', sesion_id: sesion.id, hora: sesion.hora, modalidad: sesion.modalidad, fecha: sesion.fecha }
          );
          this.cerrarModalReclamarPlaza();
          await this.cargarCalendario();
          this.mensajeExito.set('¡Plaza reclamada con recuperación!');
          setTimeout(() => this.mensajeExito.set(null), 4000);
        } else {
          this.mostrarErrorReclamar(data?.[0]?.mensaje || 'Error al usar la recuperación');
        }
      }

      // Quitar de lista de espera ya que reclamó la plaza
      if (plazaReclamada) {
        await this.quitarDeListaEsperaTrasReclamar(uid, sesion.id);
      }

    } catch (err: any) {
      console.error('Error:', err);
      const deRed = navigator.onLine === false || /failed to fetch|networkerror|load failed/i.test(String(err?.message ?? ''));
      this.mostrarErrorReclamar(deRed
        ? 'No se ha podido conectar. Comprueba tu conexión y vuelve a intentarlo.'
        : (err?.message || 'Error al reclamar la plaza'));
    } finally {
      this.reclamandoPlaza.set(false);
    }
  }

  private async quitarDeListaEsperaTrasReclamar(usuarioId: string, sesionId: number) {
    const { error } = await supabase().rpc('quitar_lista_espera', {
      p_usuario_id: usuarioId,
      p_sesion_id: sesionId
    });

    if (error) {
      console.warn('No se pudo quitar de lista de espera tras reclamar plaza:', error);
    }
  }

  private async obtenerReservaActivaUsuario(sesionId: number, usuarioId: string): Promise<{ id: number } | null> {
    const { data, error } = await supabase()
      .from('reservas')
      .select('id')
      .eq('sesion_id', sesionId)
      .eq('usuario_id', usuarioId)
      .eq('estado', 'activa')
      .maybeSingle();

    if (error) {
      console.warn('No se pudo comprobar si el usuario ya tenia reserva activa:', error);
      return null;
    }

    return data;
  }

  private esSesionFutura(fecha?: string | null, hora?: string | null): boolean {
    if (!fecha || !hora) return false;

    const horaNormalizada = hora.length === 5 ? `${hora}:00` : hora;
    const fechaHora = new Date(`${fecha}T${horaNormalizada}`);
    return Number.isFinite(fechaHora.getTime()) && fechaHora > new Date();
  }

  async cargarCalendario() {
    this.cargando.set(true);
    this.error.set(null);
    // NO resetear mensajeExito aquí - se gestiona con setTimeout y botón de cierre

    try {
      const anio = this.anioActual();
      const mes = this.mesActual();
      const client = supabase();

      if (esMesAnterior(anio, mes)) {
        this.mesAgenda.set({ anio, mes, abierto: false });
        const dias = this.construirDiasCalendario(anio, mes, new Map(), []);
        this.diasCalendario.set(dias);
        return;
      }

      // Cargar agenda del mes
      try {
        const { data: agendaData, error: agendaError } = await client
          .from('agenda_mes')
          .select('*')
          .eq('anio', anio)
          .eq('mes', mes)
          .maybeSingle();

        if (agendaError && agendaError.code !== 'PGRST116') {
          console.error('Error cargando agenda:', agendaError);
        }

        this.mesAgenda.set(agendaData || { anio, mes, abierto: false });
      } catch (err) {
        console.error('Error al cargar agenda del mes:', err);
        this.mesAgenda.set({ anio, mes, abierto: false });
      }

      // Calcular fechas del mes correctamente
      const primerDia = `${anio}-${mes.toString().padStart(2, '0')}-01`;
      // Último día del mes: creamos fecha del siguiente mes día 0
      const ultimoDiaMes = new Date(anio, mes, 0).getDate();
      const ultimoDia = `${anio}-${mes.toString().padStart(2, '0')}-${ultimoDiaMes.toString().padStart(2, '0')}`;

      // Cargar festivos
      const festivosMap = new Map<string, string>();
      try {
        const { data: festivosData, error: festivosError } = await client
          .from('festivos')
          .select('fecha, descripcion')
          .gte('fecha', primerDia)
          .lte('fecha', ultimoDia);

        if (festivosError) {
          console.warn('Error cargando festivos:', festivosError);
        } else {
          (festivosData || []).forEach((f) => festivosMap.set(f.fecha, f.descripcion));
        }
      } catch (err) {
        console.warn('Error al cargar festivos:', err);
      }

      let reservasData: ReservaDB[] = [];

      // Cargar reservas
      try {
        if (this.esAdmin()) {
          // ADMIN: cargar todas las reservas del mes
          const { data, error } = await client
            .from('reservas')
            .select(
              `
              id,
              sesion_id,
              usuario_id,
              estado,
              sesiones!inner (
                fecha,
                hora,
                modalidad
              )
            `,
            )
            .gte('sesiones.fecha', primerDia)
            .lte('sesiones.fecha', ultimoDia)
            .eq('estado', 'activa');

          if (error) {
            console.warn('Error cargando reservas:', error);
          } else {
            reservasData = (data as ReservaDB[]) || [];
          }

          // ADMIN: cargar tambien la lista de espera del mes
          try {
            const { data: esperasDataRaw, error: esperasError } = await client
              .from('lista_espera')
              .select(`
                id,
                sesion_id,
                usuario_id,
                sesiones!inner (
                  fecha,
                  hora,
                  modalidad
                )
              `)
              .gte('sesiones.fecha', primerDia)
              .lte('sesiones.fecha', ultimoDia);

            if (esperasError) {
              console.warn('Error cargando lista de espera:', esperasError);
            } else if (esperasDataRaw) {
              const esperasMapped = esperasDataRaw.map((e: any) => ({
                id: e.id,
                sesion_id: e.sesion_id,
                usuario_id: e.usuario_id,
                estado: 'en_espera',
                sesiones: e.sesiones
              }));
              reservasData = [...reservasData, ...esperasMapped];
            }
          } catch (err) {
            console.warn('Error al cargar lista de espera:', err);
          }

          // Cargar nombres de usuarios
          if (reservasData.length > 0) {
            try {
              const userIds = [...new Set(reservasData.map((r) => r.usuario_id))];
              const { data: usuariosData, error: usuariosError } = await client
                .from('usuarios')
                .select('id, nombre, telefono')
                .in('id', userIds);

              if (usuariosError) {
                console.warn('Error cargando usuarios:', usuariosError);
              } else {
                const usuariosMap = new Map<string, { nombre: string; telefono: string }>();
                ((usuariosData as UsuarioDB[]) || []).forEach((u) => {
                  usuariosMap.set(u.id, { nombre: u.nombre, telefono: u.telefono });
                });

                reservasData = reservasData.map((r) => ({
                  ...r,
                  usuario_nombre: usuariosMap.get(r.usuario_id)?.nombre || 'Sin nombre',
                  usuario_telefono: usuariosMap.get(r.usuario_id)?.telefono || '',
                }));
              }
            } catch (err) {
              console.warn('Error al cargar nombres de usuarios:', err);
            }
          }
        } else {
          // CLIENTE: solo sus propias reservas
          const uid = this.userId();
          if (uid) {
            const { data, error } = await client
              .from('reservas')
              .select(
                `
                id,
                sesion_id,
                usuario_id,
                estado,
                sesiones!inner (
                  fecha,
                  hora,
                  modalidad
                )
              `,
              )
              .eq('usuario_id', uid)
              .gte('sesiones.fecha', primerDia)
              .lte('sesiones.fecha', ultimoDia)
              .eq('estado', 'activa');

            if (error) {
              console.warn('Error cargando reservas del usuario:', error);
            } else {
              reservasData = ((data as ReservaDB[]) || []).map((r) => ({
                ...r,
                usuario_nombre: this.auth.usuario()?.nombre || 'Tú',
                usuario_telefono: this.auth.usuario()?.telefono || '',
              }));
            }
          }
        }
      } catch (err) {
        console.warn('Error al cargar reservas:', err);
      }

      const dias = this.construirDiasCalendario(anio, mes, festivosMap, reservasData);
      this.diasCalendario.set(dias);
    } catch (err) {
      console.error('Error general cargando calendario:', err);
      this.error.set('Error al cargar el calendario.');
    } finally {
      this.cargando.set(false);
    }
  }

  private construirDiasCalendario(
    anio: number,
    mes: number,
    festivos: Map<string, string>,
    reservasData: ReservaDB[],
  ): DiaCalendario[] {
    const dias: DiaCalendario[] = [];

    // Obtener información del mes usando Date con parámetros numéricos (evita problemas de zona horaria)
    const primerDiaDelMes = new Date(anio, mes - 1, 1);
    const ultimoDiaMes = new Date(anio, mes, 0).getDate(); // Último día del mes

    // getDay() devuelve 0=Dom, 1=Lun, etc. Convertimos a 0=Lun, 1=Mar, etc.
    let primerDiaSemana = primerDiaDelMes.getDay();
    // Convertir: Dom(0)->6, Lun(1)->0, Mar(2)->1, etc.
    primerDiaSemana = primerDiaSemana === 0 ? 6 : primerDiaSemana - 1;

    // Fecha de hoy para comparar
    const hoyDate = new Date();
    hoyDate.setHours(0, 0, 0, 0);
    const hoy = `${hoyDate.getFullYear()}-${(hoyDate.getMonth() + 1).toString().padStart(2, '0')}-${hoyDate.getDate().toString().padStart(2, '0')}`;

    const mesAbierto = this.mesAgenda()?.abierto ?? false;
    const userId = this.userId();

    // Mapa de reservas por fecha
    const reservasPorFecha = new Map<string, ReservaCalendario[]>();
    reservasData.forEach((r) => {
      if (!r.sesiones) return;

      // Supabase puede devolver un objeto o un array dependiendo de la relación
      const sesion = Array.isArray(r.sesiones) ? r.sesiones[0] : r.sesiones;
      if (!sesion) return;

      const fecha = sesion.fecha;
      const hora = sesion.hora.substring(0, 5);

      const reserva: ReservaCalendario = {
        id: r.id,
        sesion_id: r.sesion_id,
        usuario_nombre: r.usuario_nombre || 'Desconocido',
        usuario_telefono: r.usuario_telefono || '',
        hora: hora,
        modalidad: sesion.modalidad as 'focus' | 'reducido',
        estado: r.estado,
        es_propia: r.usuario_id === userId,
        usuario_id: r.usuario_id
      };

      if (!reservasPorFecha.has(fecha)) {
        reservasPorFecha.set(fecha, []);
      }
      reservasPorFecha.get(fecha)!.push(reserva);
    });

    // Días del mes anterior para completar primera semana
    if (primerDiaSemana > 0) {
      const mesAnterior = mes === 1 ? 12 : mes - 1;
      const anioAnterior = mes === 1 ? anio - 1 : anio;
      const ultimoDiaMesAnterior = new Date(anio, mes - 1, 0).getDate();

      for (let i = primerDiaSemana - 1; i >= 0; i--) {
        const dia = ultimoDiaMesAnterior - i;
        const fecha = `${anioAnterior}-${mesAnterior.toString().padStart(2, '0')}-${dia.toString().padStart(2, '0')}`;

        // Calcular día de la semana usando Date con parámetros numéricos
        const fechaObj = new Date(anioAnterior, mesAnterior - 1, dia);
        let diaSemana = fechaObj.getDay();
        diaSemana = diaSemana === 0 ? 6 : diaSemana - 1; // Convertir a formato Lun=0

        dias.push({
          fecha,
          dia,
          diaSemana,
          esDelMes: false,
          esHoy: false,
          esPasado: true,
          esLaborable: false,
          esFestivo: false,
          mesAbierto: false,
          reservas: [],
        });
      }
    }

    // Días del mes actual
    for (let dia = 1; dia <= ultimoDiaMes; dia++) {
      const fecha = `${anio}-${mes.toString().padStart(2, '0')}-${dia.toString().padStart(2, '0')}`;

      // Usar Date con parámetros numéricos para evitar problemas de zona horaria
      const fechaObj = new Date(anio, mes - 1, dia);
      let diaSemana = fechaObj.getDay();
      // Convertir: Dom(0)->6, Lun(1)->0, Mar(2)->1, etc.
      diaSemana = diaSemana === 0 ? 6 : diaSemana - 1;

      // Laborable: Lun(0) a Vie(4)
      const esLaborable = diaSemana >= 0 && diaSemana <= 4;
      const descripcionFestivo = festivos.get(fecha);
      const esFestivo = descripcionFestivo !== undefined;
      let tipoCierre: 'festivo' | 'vacaciones' | undefined = undefined;

      if (esFestivo) {
        tipoCierre = descripcionFestivo.toLowerCase().includes('vacaciones') ? 'vacaciones' : 'festivo';
      }

      const esPasado = new Date(anio, mes - 1, dia) < hoyDate;
      dias.push({
        fecha,
        dia,
        diaSemana,
        esDelMes: true,
        esHoy: fecha === hoy,
        esPasado,
        esLaborable,
        esFestivo: mesAbierto ? esFestivo : false,
        tipoCierre: mesAbierto ? tipoCierre : undefined,
        mesAbierto,
        reservas: mesAbierto ? (reservasPorFecha.get(fecha) || []) : [],
      });
    }

    // Días del mes siguiente para completar última semana
    const totalDias = dias.length;
    const diasFaltantes = totalDias % 7 === 0 ? 0 : 7 - (totalDias % 7);

    if (diasFaltantes > 0) {
      const mesSiguiente = mes === 12 ? 1 : mes + 1;
      const anioSiguiente = mes === 12 ? anio + 1 : anio;

      for (let dia = 1; dia <= diasFaltantes; dia++) {
        const fecha = `${anioSiguiente}-${mesSiguiente.toString().padStart(2, '0')}-${dia.toString().padStart(2, '0')}`;

        const fechaObj = new Date(anioSiguiente, mesSiguiente - 1, dia);
        let diaSemana = fechaObj.getDay();
        diaSemana = diaSemana === 0 ? 6 : diaSemana - 1;

        dias.push({
          fecha,
          dia,
          diaSemana,
          esDelMes: false,
          esHoy: false,
          esPasado: false,
          esLaborable: false,
          esFestivo: false,
          mesAbierto: false,
          reservas: [],
        });
      }
    }

    return dias;
  }

  mesAnterior() {
    if (this.mesActual() === 1) {
      this.mesActual.set(12);
      this.anioActual.update((a) => a - 1);
    } else {
      this.mesActual.update((m) => m - 1);
    }
    this.modoEdicion.set(false);
    this.festivosSeleccionados.set(new Set());
    this.festivosInicialesMap.set(new Map());
    this.cargarCalendario();
  }

  mesSiguiente() {
    if (this.mesActual() === 12) {
      this.mesActual.set(1);
      this.anioActual.update((a) => a + 1);
    } else {
      this.mesActual.update((m) => m + 1);
    }
    this.modoEdicion.set(false);
    this.festivosSeleccionados.set(new Set());
    this.festivosInicialesMap.set(new Map());
    this.cargarCalendario();
  }

  activarModoEdicion() {
    if (!this.esAdmin()) return;

    const festivosActuales = new Set<string>();
    const festivosMap = new Map<string, string>();
    this.diasCalendario().forEach((dia) => {
      if (dia.esFestivo && dia.esDelMes) {
        festivosActuales.add(dia.fecha);
        let desc = 'Día festivo/cerrado';
        if (dia.tipoCierre === 'vacaciones') desc = 'Vacaciones';
        else if (dia.tipoCierre === 'festivo') desc = 'Día festivo';
        festivosMap.set(dia.fecha, desc);
      }
    });

    // Track if month was already open when entering edit mode
    this.mesYaEstabAbierto.set(this.mesEstaAbierto());
    this.festivosSeleccionados.set(festivosActuales);
    this.festivosInicialesMap.set(festivosMap);
    this.modoEdicion.set(true);
    this.error.set(null);
    this.mensajeExito.set(null);
  }

  cancelarEdicion() {
    this.modoEdicion.set(false);
    this.festivosSeleccionados.set(new Set());
    this.festivosInicialesMap.set(new Map());
    this.error.set(null);
  }

  toggleFestivo(dia: DiaCalendario) {
    if (!this.modoEdicion() || !dia.esDelMes || !dia.esLaborable) return;

    const festivos = new Set(this.festivosSeleccionados());

    if (festivos.has(dia.fecha)) {
      festivos.delete(dia.fecha);
    } else {
      festivos.add(dia.fecha);
    }

    this.festivosSeleccionados.set(festivos);
  }

  esFestivoSeleccionado(fecha: string): boolean {
    return this.festivosSeleccionados().has(fecha);
  }

  guardarYAbrirMes() {
    if (!this.esAdmin()) return;

    const festivos = this.festivosSeleccionados();
    const conflictos: ConflictoCierre[] = [];

    this.diasCalendario().forEach((dia) => {
      if (festivos.has(dia.fecha) && dia.reservas.length > 0) {
        conflictos.push({
          fecha: dia.fecha,
          numReservas: dia.reservas.length,
        });
      }
    });

    const nuevosFestivos = Array.from(festivos).filter(f => !this.festivosInicialesMap().has(f));

    if (conflictos.length > 0 || nuevosFestivos.length > 0) {
      this.conflictosCierre.set(conflictos);
      this.mostrarModalConfirmacion.set(true);
    } else {
      this.procesarGuardado(false);
    }
  }

  cancelarCierre() {
    this.mostrarModalConfirmacion.set(false);
    this.conflictosCierre.set([]);
    this.tipoCierreSeleccionado.set(null);
  }

  confirmarCierreConConflictos(tipoCierre: 'festivo' | 'vacaciones') {
    this.tipoCierreSeleccionado.set(tipoCierre);
    this.mostrarModalConfirmacion.set(false);
    // Only generate recoveries if closure type is 'festivo'
    const generarRecuperaciones = tipoCierre === 'festivo';
    this.procesarGuardado(generarRecuperaciones);
  }

  async procesarGuardado(generarRecuperaciones: boolean = true) {
    if (!this.esAdmin()) return;

    this.guardando.set(true);
    this.error.set(null);
    this.mensajeExito.set(null);

    try {
      const anio = this.anioActual();
      const mes = this.mesActual();
      const client = supabase();

      const primerDia = `${anio}-${mes.toString().padStart(2, '0')}-01`;
      const ultimoDiaMes = new Date(anio, mes, 0).getDate();
      const ultimoDia = `${anio}-${mes.toString().padStart(2, '0')}-${ultimoDiaMes.toString().padStart(2, '0')}`;

      const festivosArray = [...this.festivosSeleccionados()];
      const numFestivos = festivosArray.length;
      const tipoDescripcion = this.tipoCierreSeleccionado() === 'vacaciones' ? 'Vacaciones' : 'Día festivo';
      const festivosInsert = festivosArray.map((fecha) => {
        let desc = this.festivosInicialesMap().get(fecha);
        if (!desc) desc = tipoDescripcion;
        return { fecha, descripcion: desc };
      });

      // Los festivos nuevos de días que aún no tienen reservas se guardan DESPUÉS de
      // generar sesiones y reservas fijas. Si se guardan antes, generar_sesiones_mes no
      // crea clases ese día y no queda nada que cancelar con recuperación (pasó al abrir
      // noviembre de 2026 con el 2/11 ya marcado).
      const festivosAplazados = generarRecuperaciones
        ? await this.obtenerFestivosAplazados(client, festivosArray, primerDia, ultimoDia)
        : new Set<string>();

      if (!festivosAplazados) {
        this.error.set('No se pudo comprobar qué días cerrados son nuevos. No se ha guardado nada, inténtalo de nuevo.');
        return;
      }

      const { error: deleteError } = await client
        .from('festivos')
        .delete()
        .gte('fecha', primerDia)
        .lte('fecha', ultimoDia);

      if (deleteError) {
        console.error('Error eliminando festivos:', deleteError);
        this.error.set(`Error al limpiar festivos: ${deleteError.message}`);
        return;
      }

      const festivosAhora = festivosInsert.filter((f) => !festivosAplazados.has(f.fecha));

      if (festivosAhora.length > 0) {
        const { error: insertError } = await client.from('festivos').insert(festivosAhora);

        if (insertError) {
          console.error('Error insertando festivos:', insertError);
          this.error.set(`Error al guardar festivos: ${insertError.message}`);
          return;
        }
      }

      const { data: existente } = await client
        .from('agenda_mes')
        .select('anio, mes, abierto')
        .eq('anio', anio)
        .eq('mes', mes)
        .maybeSingle();
      const mesAbiertoAntes = Boolean(existente?.abierto);

      if (existente) {
        const { error: updateError } = await client
          .from('agenda_mes')
          .update({ abierto: true })
          .eq('anio', anio)
          .eq('mes', mes);

        if (updateError) {
          console.error('Error actualizando agenda_mes:', updateError);
          this.error.set(`Error al abrir el mes: ${updateError.message}`);
          return;
        }
      } else {
        const { error: insertError } = await client
          .from('agenda_mes')
          .insert({ anio, mes, abierto: true });

        if (insertError) {
          console.error('Error insertando agenda_mes:', insertError);
          this.error.set(`Error al abrir el mes: ${insertError.message}`);
          return;
        }
      }

      // 1. PRIMERO Generar sesiones del mes y regenerar reservas.
      // Así si hay sesiones nuevas, se crean, y si el usuario tiene clases fijas se asientan,
      // ANTES de verificar los festivos.
      const { error: genError } = await client.rpc('generar_sesiones_mes', {
        p_anio: anio,
        p_mes: mes,
      });

      if (genError) {
        console.error('No se pudieron generar sesiones automáticamente:', genError);
        await this.restaurarAperturaMes(client, anio, mes, mesAbiertoAntes);
        this.error.set(`No se pudo abrir el mes porque falló la generación de sesiones: ${genError.message}`);
        return;
      }

      let mensajeSyncReservas = '';
      try {
        const regenData = await regenerarReservasFuturas(client, undefined, {
          reactivarCanceladas: !mesAbiertoAntes,
          fechaDesde: primerDia,
          fechaHasta: ultimoDia,
        });
        mensajeSyncReservas = formatearResultadoReservas(regenData);
        console.log('Reservas regeneradas:', regenData);
      } catch (regenError: any) {
        console.error('No se pudieron generar reservas automáticamente:', regenError);
        await this.restaurarAperturaMes(client, anio, mes, mesAbiertoAntes);
        this.error.set(`No se pudo abrir el mes por un error técnico al sincronizar reservas fijas: ${regenError.message || 'error desconocido'}`);
        return;
      }

      const festivosDespues = festivosInsert.filter((f) => festivosAplazados.has(f.fecha));

      if (festivosDespues.length > 0) {
        const { error: insertAplazadosError } = await client.from('festivos').insert(festivosDespues);

        if (insertAplazadosError) {
          // Sin el festivo guardado no se cancela nada: esas clases seguirían siendo
          // normales. Se deja el mes como estaba para que el admin vuelva a guardar.
          console.error('Error insertando festivos aplazados:', insertAplazadosError);
          await this.restaurarAperturaMes(client, anio, mes, mesAbiertoAntes);
          this.error.set(`Error al guardar festivos: ${insertAplazadosError.message}. Vuelve a guardar el mes.`);
          return;
        }
      }

      let recuperacionesGeneradas = 0;
      let recuperacionesOmitidasPorPasadas = 0;

      // 2. AHORA cancelar las reservas que caigan en los festivos marcados (utilizando el RPC seguro)
      if (numFestivos > 0) {
        const { data: reservasAfectadas, error: reservasAfectadasError } = await client
          .from('reservas')
          .select('id, usuario_id, sesiones!inner(fecha, hora, modalidad)')
          .in('sesiones.fecha', festivosArray)
          .eq('estado', 'activa');

        if (reservasAfectadasError) {
          console.error('Error buscando reservas en días cerrados:', reservasAfectadasError);
          this.error.set(`Los días se han cerrado, pero no se pudieron cancelar sus clases: ${reservasAfectadasError.message}. Vuelve a guardar el mes.`);
          return;
        }

        if (reservasAfectadas && reservasAfectadas.length > 0) {
          const promises = reservasAfectadas.map(async (reserva) => {
            const sesion = Array.isArray(reserva.sesiones) ? reserva.sesiones[0] : reserva.sesiones;
            const fechaFormateada = sesion?.fecha ? sesion.fecha.split('-').reverse().join('/') : '';
            const horaFormateada = sesion?.hora?.substring(0, 5) || '';
            const generarRecuperacionReserva =
              generarRecuperaciones && this.esSesionFutura(sesion?.fecha, sesion?.hora);

            if (generarRecuperaciones && !generarRecuperacionReserva) {
              recuperacionesOmitidasPorPasadas++;
            }

            const tituloNotif = generarRecuperaciones
              ? '🏖️ Clase cancelada por festivo'
              : '🏖️ Clase cancelada por vacaciones';
            const mensajeNotif = `Tu clase del ${fechaFormateada} a las ${horaFormateada} ha sido cancelada por ${generarRecuperaciones ? 'festivo' : 'vacaciones'}.${generarRecuperacionReserva ? ' Se ha generado una recuperación.' : ''}`;

            const { data, error } = await client.rpc('cancelar_reserva_admin', {
              p_reserva_id: reserva.id,
              p_generar_recuperacion: generarRecuperacionReserva,
              p_titulo_notif: tituloNotif,
              p_mensaje_notif: mensajeNotif
            });

            if (!error && data && data.length > 0 && data[0].ok) {
              if (generarRecuperacionReserva) recuperacionesGeneradas++;

              // Notificación push
              try {
                await enviarPushUsuario(
                  {
                    usuario_id: reserva.usuario_id,
                    tipo: 'cancelacion',
                    data: {
                      titulo: tituloNotif,
                      fecha: fechaFormateada,
                      hora: horaFormateada
                    }
                  },
                  `cancelacion festivo ${reserva.usuario_id}`,
                );
              } catch (e) {
                console.warn('[Push] Error enviando push cancelacion:', e);
              }
            }
          });

          await Promise.allSettled(promises);

          // Marcar las cancelaciones por festivo/vacaciones como cancelada_por_sync=true.
          // Why: cancelar_reserva_admin deja cancelada_por_sync=false, lo que hace
          // indistinguible una cancelación por festivo de una manual puntual. Al marcar
          // estas como "por sync", si el admin reedita el mes y quita un festivo,
          // regenerar_reservas_futuras puede reactivarlas (la cancelación es temporal).
          const idsCanceladasPorFestivo = reservasAfectadas.map(r => r.id);
          const { error: marcarSyncError } = await client
            .from('reservas')
            .update({ cancelada_por_sync: true })
            .in('id', idsCanceladasPorFestivo)
            .eq('estado', 'cancelada');
          if (marcarSyncError) {
            console.warn('No se pudo marcar cancelada_por_sync en cancelaciones por festivo:', marcarSyncError);
          }
        }
      }

      if (recuperacionesGeneradas > 0) {
        console.log(`Total recuperaciones generadas y enviadas de manera segura: ${recuperacionesGeneradas}`);
      }

      // Mensaje de éxito según lo que se hizo
      if (numFestivos > 0) {
        const tipoCierre = generarRecuperaciones ? 'cerrado' : 'cerrado por vacaciones';
        let mensaje = `Configuración guardada: ${numFestivos} día${numFestivos > 1 ? 's' : ''} ${tipoCierre}.`;
        if (recuperacionesGeneradas > 0) {
          mensaje += ` Se generaron ${recuperacionesGeneradas} recuperación${recuperacionesGeneradas > 1 ? 'es' : ''}.`;
        }
        if (recuperacionesOmitidasPorPasadas > 0) {
          mensaje += ` ${recuperacionesOmitidasPorPasadas} no generaron recuperación porque la clase ya había empezado.`;
        }
        if (mensajeSyncReservas) {
          mensaje += ` ${mensajeSyncReservas}`;
        }
        this.mensajeExito.set(mensaje);
      } else {
        const detalleSync = mensajeSyncReservas ? ` ${mensajeSyncReservas}` : '';
        this.mensajeExito.set(`Mes abierto correctamente.`);
      }
      this.modoEdicion.set(false);
      this.festivosSeleccionados.set(new Set());

      await this.cargarCalendario();
    } catch (err) {
      console.error('Error:', err);
      this.error.set('Error inesperado al guardar.');
    } finally {
      this.guardando.set(false);
    }
  }

  private async restaurarAperturaMes(
    client: ReturnType<typeof supabase>,
    anio: number,
    mes: number,
    abierto: boolean,
  ): Promise<void> {
    const { error } = await client
      .from('agenda_mes')
      .update({ abierto })
      .eq('anio', anio)
      .eq('mes', mes);

    if (error) {
      console.warn('No se pudo restaurar el estado de apertura del mes:', error);
    }
  }

  /**
   * Días cerrados como festivo en este guardado que hay que insertar después de
   * generar sesiones y reservas: no estaban ya en festivos, son posteriores a hoy y
   * todavía no tienen ninguna reserva (p. ej. al abrir el mes por primera vez).
   * Los que ya tienen reservas siguen el orden de siempre, que ya las cancela con
   * recuperación, y así tampoco se reactivan reservas canceladas antes.
   * Devuelve null si no se ha podido comprobar.
   */
  private async obtenerFestivosAplazados(
    client: ReturnType<typeof supabase>,
    festivos: string[],
    primerDia: string,
    ultimoDia: string,
  ): Promise<Set<string> | null> {
    const hoy = this.formatearFechaISO(new Date());
    const futuros = festivos.filter((fecha) => fecha > hoy);
    if (futuros.length === 0) return new Set();

    const { data: guardados, error: guardadosError } = await client
      .from('festivos')
      .select('fecha')
      .gte('fecha', primerDia)
      .lte('fecha', ultimoDia);

    if (guardadosError) {
      console.error('Error leyendo festivos guardados:', guardadosError);
      return null;
    }

    const yaCerrados = new Set((guardados || []).map((f) => f.fecha));
    const nuevos = futuros.filter((fecha) => !yaCerrados.has(fecha));
    if (nuevos.length === 0) return new Set();

    // Sesiones de esos días con alguna reserva (en cualquier estado). Se consulta por
    // sesiones y no por reservas para no depender del límite de filas de PostgREST.
    const { data: sesionesConReservas, error: reservasError } = await client
      .from('sesiones')
      .select('fecha, reservas!inner(id)')
      .in('fecha', nuevos)
      .limit(1, { referencedTable: 'reservas' });

    if (reservasError) {
      console.error('Error comprobando reservas de los festivos nuevos:', reservasError);
      return null;
    }

    const conReservas = new Set((sesionesConReservas || []).map((s) => s.fecha));
    return new Set(nuevos.filter((fecha) => !conReservas.has(fecha)));
  }

  async cerrarMes() {
    if (!this.esAdmin()) return;

    if (
      !await this.confirmation.confirm({
        titulo: 'Cerrar mes',
        mensaje: '¿Estás seguro de cerrar este mes? Los usuarios no podrán hacer nuevas reservas.',
        tipo: 'warning',
        textoConfirmar: 'Cerrar Mes'
      })
    ) {
      return;
    }

    this.guardando.set(true);
    this.error.set(null);

    try {
      const anio = this.anioActual();
      const mes = this.mesActual();
      const client = supabase();

      const { data: existente } = await client
        .from('agenda_mes')
        .select('anio, mes')
        .eq('anio', anio)
        .eq('mes', mes)
        .maybeSingle();

      if (existente) {
        const { error } = await client
          .from('agenda_mes')
          .update({ abierto: false })
          .eq('anio', anio)
          .eq('mes', mes);

        if (error) {
          this.error.set(`Error al cerrar el mes: ${error.message}`);
          return;
        }
      } else {
        const { error } = await client.from('agenda_mes').insert({ anio, mes, abierto: false });

        if (error) {
          this.error.set(`Error al cerrar el mes: ${error.message}`);
          return;
        }
      }

      this.mensajeExito.set('Mes cerrado.');
      await this.cargarCalendario();
    } catch (err) {
      console.error('Error:', err);
      this.error.set('Error inesperado.');
    } finally {
      this.guardando.set(false);
    }
  }

  getDiaClases(dia: DiaCalendario): string {
    const clases = ['dia-celda'];

    if (!dia.esDelMes) clases.push('dia-celda--otro-mes');
    if (dia.esHoy) clases.push('dia-celda--hoy');

    // Días pasados (antes de hoy)
    if (dia.esPasado && dia.esDelMes) clases.push('dia-celda--pasado');

    // Fin de semana (Sáb=5, Dom=6) o festivo = bloqueado
    if (!dia.esLaborable && dia.esDelMes) clases.push('dia-celda--bloqueado');

    if (dia.esDelMes && dia.esLaborable) {
      if (this.modoEdicion()) {
        if (this.esFestivoSeleccionado(dia.fecha)) {
          clases.push('dia-celda--festivo-seleccionado');
        }
      } else {
        if (dia.esFestivo) clases.push('dia-celda--festivo');
      }
    }

    // Solo mostrar indicador de reservas si no es día festivo y no es pasado
    if (dia.reservas.length > 0 && !this.modoEdicion() && !dia.esFestivo && !dia.esPasado) {
      clases.push('dia-celda--con-reservas');
    }

    return clases.join(' ');
  }



  cerrarDetalleDia() {
    this.diaSeleccionado.set(null);
    this.sesionesDiaSeleccionado.set([]);
    // NO resetear mensajeExito aquí - debe permanecer visible después de cerrar el modal
    this.error.set(null);
    // Reset modo cambio
    this.modoCambio.set(false);
    this.reservaACambiar.set(null);
    this.sesionesDisponiblesCambio.set([]);
  }

  getReservasCount(dia: DiaCalendario, tipo: 'focus' | 'reducido'): number {
    return dia.reservas.filter((r) => r.modalidad === tipo && r.estado !== 'en_espera').length;
  }

  getEsperaCount(dia: DiaCalendario): number {
    return dia.reservas.filter((r) => r.estado === 'en_espera').length;
  }

  getEsperaCountPorModalidad(dia: DiaCalendario, tipo: 'focus' | 'reducido'): number {
    return dia.reservas.filter((r) => r.modalidad === tipo && r.estado === 'en_espera').length;
  }

  // === FUNCIONES MODO CAMBIO DE CITA ===

  /**
   * Inicia el modo cambio: guarda la reserva a cambiar y carga sesiones disponibles
   */
  async iniciarCambio(reserva: { id: number; sesion_id: number; hora: string }, fecha: string, modalidad: string) {
    // VALIDACIÓN LOCAL: Verificar si falta menos de 1 hora
    const fechaHoraReserva = new Date(`${fecha}T${reserva.hora}:00`);
    const ahora = new Date();
    const diferenciaMs = fechaHoraReserva.getTime() - ahora.getTime();
    const unaHoraMs = 60 * 60 * 1000;

    if (diferenciaMs < unaHoraMs) {
      this.error.set('No se puede cambiar el turno con menos de 1 hora de antelación.');
      return;
    }

    this.reservaACambiar.set({ ...reserva, fecha, modalidad });
    this.modoCambio.set(true);
    await this.cargarSesionesParaCambio(modalidad);
  }

  /**
   * Cancela el modo cambio y vuelve a la vista normal del día
   */
  cancelarModoCambio() {
    this.modoCambio.set(false);
    this.reservaACambiar.set(null);
    this.sesionesDisponiblesCambio.set([]);
    this.diaCambioSeleccionado.set(null);
  }

  /**
   * Selecciona un día en el mini-calendario del modo cambio
   */
  seleccionarDiaCambio(fecha: string) {
    this.diaCambioSeleccionado.set(fecha);
  }

  /**
   * Vuelve al mini-calendario de selección de día
   */
  volverAMiniCalendario() {
    this.diaCambioSeleccionado.set(null);
  }

  /**
   * Helper para obtener nombre del día de la semana
   */
  getNombreDia(fecha: string): string {
    const date = new Date(fecha + 'T12:00:00');
    return date.toLocaleDateString('es-ES', { weekday: 'short' });
  }

  /**
   * Helper para obtener número del día
   */
  getNumeroDia(fecha: string): number {
    return new Date(fecha + 'T12:00:00').getDate();
  }

  /**
   * Carga todas las sesiones futuras de la modalidad del usuario para el cambio.
   * Solo muestra sesiones del mismo mes que la clase a cambiar.
   */
  async cargarSesionesParaCambio(modalidad: string) {
    const uid = this.userId();
    if (!uid) return;

    this.cargandoCambio.set(true);

    try {
      const ahora = new Date();
      const hoyStr = ahora.toISOString().split('T')[0];

      // Usar el mes de la reserva que se está cambiando (no el mes visualizado)
      const reserva = this.reservaACambiar();
      if (!reserva?.fecha) {
        this.error.set('No se pudo determinar la fecha de la reserva.');
        return;
      }

      const fechaReserva = new Date(reserva.fecha + 'T12:00:00');
      const anio = fechaReserva.getFullYear();
      const mes = fechaReserva.getMonth() + 1;

      // Obtener todas las sesiones del mismo mes que la reserva a cambiar
      const primerDia = `${anio}-${mes.toString().padStart(2, '0')}-01`;
      const ultimoDiaMes = new Date(anio, mes, 0).getDate();
      const ultimoDia = `${anio}-${mes.toString().padStart(2, '0')}-${ultimoDiaMes.toString().padStart(2, '0')}`;

      // Usar el mayor entre hoy y el primer día del mes para el límite inferior
      // Esto asegura que solo se muestren sesiones futuras Y del mismo mes
      const fechaMinima = hoyStr > primerDia ? hoyStr : primerDia;

      // Cargar festivos del mes para mostrarlos bloqueados en el calendario
      const festivosSet = new Set<string>();
      try {
        const { data: festivosData, error: festivosError } = await supabase()
          .from('festivos')
          .select('fecha')
          .gte('fecha', primerDia)
          .lte('fecha', ultimoDia);

        if (!festivosError && festivosData) {
          festivosData.forEach(f => festivosSet.add(f.fecha));
        }
      } catch (err) {
        console.warn('Error cargando festivos para cambio:', err);
      }
      // Guardar festivos para usarlos en la vista del calendario
      this.festivosCambio.set(festivosSet);

      const { data: sesiones, error } = await supabase()
        .from('sesiones')
        .select('*')
        .eq('modalidad', modalidad)
        .eq('cancelada', false)
        .gte('fecha', fechaMinima)
        .lte('fecha', ultimoDia)
        .order('fecha')
        .order('hora');

      if (error) throw error;
      if (!sesiones || sesiones.length === 0) {
        this.sesionesDisponiblesCambio.set([]);
        return;
      }

      // Filtrar sesiones que ya han comenzado (pero NO excluir festivos - se mostrarán bloqueados)
      const ahoras = ahora.getTime();

      // Cargar horarios activos para filtrar sesiones huérfanas (sesiones de horarios eliminados)
      const { data: horariosActivos } = await supabase()
        .from('horarios_disponibles')
        .select('hora, modalidad, dia_semana')
        .eq('activo', true);

      const sesionesFuturas = sesiones.filter(s => {
        // Excluir sesiones en días festivos del listado de sesiones disponibles
        // (los festivos se muestran en el calendario pero bloqueados, sin sesiones)
        if (festivosSet.has(s.fecha)) return false;

        const fechaHoraSesion = new Date(`${s.fecha}T${s.hora}`).getTime();
        if (fechaHoraSesion <= ahoras) return false;

        // Filtrar sesiones huérfanas: solo incluir si corresponde a un horario activo
        if (horariosActivos && horariosActivos.length > 0) {
          const fechaObj = new Date(s.fecha + 'T12:00:00');
          let diaSemana = fechaObj.getDay(); // 0=Dom, 1=Lun...
          if (diaSemana === 0) diaSemana = 7; // Dom->7 (no laborable)
          const horaCorta = s.hora.slice(0, 5);
          const tieneHorarioActivo = horariosActivos.some(h =>
            h.hora.slice(0, 5) === horaCorta &&
            h.modalidad === s.modalidad &&
            h.dia_semana === diaSemana
          );
          if (!tieneHorarioActivo) return false;
        }

        return true;
      });


      // Obtener reservas activas del usuario en estas sesiones
      const { data: reservas } = await supabase()
        .from('reservas')
        .select('sesion_id')
        .eq('usuario_id', uid)
        .eq('estado', 'activa')
        .in('sesion_id', sesionesFuturas.map(s => s.id));

      const tieneReservaSet = new Set(reservas?.map(r => r.sesion_id) || []);

      // Obtener lista de espera
      const { data: espera } = await supabase()
        .from('lista_espera')
        .select('sesion_id')
        .eq('usuario_id', uid)
        .in('sesion_id', sesionesFuturas.map(s => s.id));

      const esperaSet = new Set(espera?.map(e => e.sesion_id) || []);

      // Obtener disponibilidad
      const { data: disponibilidad } = await supabase()
        .from('vista_sesiones_disponibilidad')
        .select('sesion_id, plazas_ocupadas, plazas_disponibles')
        .in('sesion_id', sesionesFuturas.map(s => s.id));

      const dispMap = new Map(disponibilidad?.map(d => [d.sesion_id, d]) || []);

      // Construir lista de sesiones
      const sesionesParaCambio: SesionDia[] = sesionesFuturas.map(s => {
        const disp = dispMap.get(s.id);
        return {
          id: s.id,
          hora: s.hora.slice(0, 5),
          modalidad: s.modalidad,
          capacidad: s.capacidad,
          plazas_ocupadas: disp?.plazas_ocupadas || 0,
          plazas_disponibles: disp?.plazas_disponibles ?? s.capacidad,
          tiene_reserva: tieneReservaSet.has(s.id),
          en_lista_espera: esperaSet.has(s.id),
          // Campo extra para mostrar fecha en el cambio
          fecha: s.fecha
        };
      });

      this.sesionesDisponiblesCambio.set(sesionesParaCambio);

    } catch (err) {
      console.error('Error cargando sesiones para cambio:', err);
      this.error.set('Error al cargar sesiones disponibles.');
    } finally {
      this.cargandoCambio.set(false);
    }
  }

  /**
   * Confirma el cambio de turno llamando a la función SQL
   */
  async confirmarCambioTurno(nuevaSesionId: number) {
    const uid = this.userId();
    const reserva = this.reservaACambiar();
    if (!uid || !reserva) return;

    if (!await this.confirmation.confirm({
      titulo: 'Confirmar cambio de clase',
      mensaje: '¿Estás seguro de cambiar tu clase a este nuevo horario?',
      tipo: 'info',
      textoConfirmar: 'Sí, cambiar'
    })) {
      return;
    }

    // VALIDACIÓN LOCAL: Verificar si falta menos de 1 hora
    const fechaHoraReserva = new Date(`${reserva.fecha}T${reserva.hora}:00`);
    const ahora = new Date();
    const diferenciaMs = fechaHoraReserva.getTime() - ahora.getTime();
    if (diferenciaMs < 60 * 60 * 1000) {
      this.error.set('No se puede cambiar el turno con menos de 1 hora de antelación.');
      return;
    }

    this.guardando.set(true);
    this.error.set(null);

    try {
      const { data, error } = await supabase().rpc('cambiar_turno', {
        p_usuario_id: uid,
        p_reserva_id: reserva.id,
        p_nueva_sesion_id: nuevaSesionId
      });

      if (error) throw error;

      if (data && data[0]?.ok) {
        // Registrar en auditoría
        const sesionNueva = this.sesionesDisponiblesCambio().find(s => s.id === nuevaSesionId);
        this.audit.registrarCambio(
          'cliente_cambio_turno',
          uid,
          this.auth.usuario()?.nombre || 'Cliente',
          `Cambio de turno por cliente: de ${reserva.hora} ${reserva.modalidad} (${reserva.fecha.split('-').reverse().join('/')}) a ${sesionNueva?.hora || ''} ${sesionNueva?.modalidad || ''} (${sesionNueva?.fecha ? sesionNueva.fecha.split('-').reverse().join('/') : ''})`,
          { reserva_id: reserva.id, sesion_anterior_id: reserva.sesion_id, sesion_nueva_id: nuevaSesionId, fecha_nueva: sesionNueva?.fecha }
        );

        // NOTIFICAR LISTA DE ESPERA si se liberó un hueco en la sesión anterior
        let usersToNotify = data[0].usuarios_notificados;
        if (typeof usersToNotify === 'string') {
          usersToNotify = usersToNotify.replace(/[{}]/g, '').split(',').map((s: string) => s.trim()).filter(Boolean);
        }
        if (usersToNotify?.length > 0) {
          for (const uid of usersToNotify) {
            try {
              await enviarHuecoDisponibleUsuario(
                {
                  usuario_id: uid,
                  data: {
                    modalidad: data[0].modalidad_anterior || reserva.modalidad || '',
                    fecha: data[0].fecha_anterior ? data[0].fecha_anterior.split('-').reverse().join('/') : reserva.fecha.split('-').reverse().join('/'),
                    hora: data[0].hora_anterior || reserva.hora || '',
                    url: `/calendario?sesion=${data[0].sesion_anterior_id || reserva.sesion_id}`
                  }
                },
                `hueco_disponible cambio turno admin ${uid}`,
              );
            } catch (pushErr) {
              console.warn('[Push] Error enviando push hueco_disponible (cambio turno):', pushErr);
            }
          }
        }

        // Primero cerrar todo
        this.cerrarDetalleDia();
        // Recargar calendario
        await this.cargarCalendario();
        // Mostrar mensaje de éxito (después de todo para que no sea borrado)
        this.mensajeExito.set(data[0].mensaje || '¡Clase cambiada correctamente!');
        setTimeout(() => this.mensajeExito.set(null), 4000);
      } else {
        this.error.set(data?.[0]?.mensaje || 'No se pudo realizar el cambio.');
      }

    } catch (err: any) {
      console.error('Error cambiando turno:', err);
      this.error.set(err.message || 'Error al cambiar el turno.');
    } finally {
      this.guardando.set(false);
    }
  }



  /**
   * Formatea una fecha para mostrar
   */
  formatearFechaCambio(fecha: string): string {
    const d = new Date(fecha + 'T12:00:00');
    const options: Intl.DateTimeFormatOptions = { weekday: 'long', day: 'numeric', month: 'long' };
    const formatted = d.toLocaleDateString('es-ES', options);
    // Capitalize first letter
    return formatted.charAt(0).toUpperCase() + formatted.slice(1);
  }

  async cancelarReserva(reservaId: number) {
    if (!await this.confirmation.confirm({
      titulo: 'Cancelar reserva',
      mensaje: '¿Estás seguro de cancelar esta reserva?',
      tipo: 'danger',
      textoConfirmar: 'Sí, cancelar',
      textoCancelar: 'No'
    })) {
      return;
    }

    this.guardando.set(true);
    this.error.set(null);
    this.mensajeExito.set(null);

    try {
      const uid = this.userId();
      if (!uid) return;

      const { data, error } = await supabase().rpc('cancelar_reserva', {
        p_usuario_id: uid,
        p_reserva_id: reservaId,
      });

      if (error) {
        this.error.set('Error al cancelar la reserva: ' + error.message);
        return;
      }

      if (data && data.length > 0) {
        const resultado = data[0];
        if (resultado.ok) {
          this.mensajeExito.set(resultado.mensaje);

          // Registrar en auditoría
          const sesion = this.sesionesDiaSeleccionado().find(s => s.mi_reserva_id === reservaId);
          const dia = this.diaSeleccionado();
          this.audit.registrarCambio(
            'cliente_cancel_reserva',
            uid,
            this.auth.usuario()?.nombre || 'Cliente',
            `Reserva cancelada por cliente: ${sesion?.hora || ''} ${sesion?.modalidad || ''} (${dia?.fecha ? dia.fecha.split('-').reverse().join('/') : ''})`,
            { reserva_id: reservaId, hora: sesion?.hora, modalidad: sesion?.modalidad, fecha: dia?.fecha }
          );

          // SEND PUSH TO WAITLIST IF ANYONE WAS NOTIFIED
          let usersToNotify = resultado.usuarios_notificados;
          if (typeof usersToNotify === 'string') {
            usersToNotify = usersToNotify.replace(/[{}]/g, '').split(',').map((s: string) => s.trim()).filter(Boolean);
          }
          if (usersToNotify?.length > 0) {
            const sesion = this.sesionesDiaSeleccionado().find(s => s.mi_reserva_id === reservaId);
            for (const notifUid of usersToNotify) {
              try {
                await enviarHuecoDisponibleUsuario(
                  {
                    usuario_id: notifUid,
                    data: {
                      modalidad: sesion?.modalidad || '',
                      fecha: dia?.fecha ? dia.fecha.split('-').reverse().join('/') : '',
                      hora: sesion?.hora || '',
                      url: `/calendario?sesion=${sesion?.id}`
                    }
                  },
                  `hueco_disponible cancelar reserva ${notifUid}`,
                );
              } catch (pushErr) {
                console.warn('[Push] Error enviando push hueco_disponible:', pushErr);
              }
            }
          }
        } else {
          this.error.set(resultado.mensaje);
        }
      }
    } catch (err) {
      console.error('Error:', err);
      this.error.set('Error al cancelar la reserva.');
    } finally {
      this.guardando.set(false);
    }
  }

  // Verifica si una reserva puede ser cancelada (al menos 1 hora antes)
  puedeCancelar(reserva: ReservaCalendario): boolean {
    const dia = this.diaSeleccionado();
    if (!dia) return false;

    const fechaHoraReserva = new Date(`${dia.fecha}T${reserva.hora}:00`);
    const ahora = new Date();
    const diferenciaMs = fechaHoraReserva.getTime() - ahora.getTime();
    const unaHoraMs = 60 * 60 * 1000;

    return diferenciaMs >= unaHoraMs;
  }

  // Cancelar reserva desde el modal y recargar datos
  async cancelarReservaDesdeModal(reservaId: number) {
    // Determinar si falta menos de 1 hora para la clase
    const sesion = this.sesionesDiaSeleccionado().find(s => s.mi_reserva_id === reservaId);
    const dia = this.diaSeleccionado();
    let generarRecuperacion = true;

    if (sesion && dia) {
      const fechaHoraReserva = new Date(`${dia.fecha}T${sesion.hora}:00`);
      const ahora = new Date();
      const diferenciaMs = fechaHoraReserva.getTime() - ahora.getTime();
      const unaHoraMs = 60 * 60 * 1000;
      generarRecuperacion = diferenciaMs >= unaHoraMs;
    }

    // Mensaje de confirmación adaptado según si se genera recuperación o no
    const mensajeConfirmacion = generarRecuperacion
      ? '¿Estás seguro de cancelar esta clase? Se generará una recuperación.'
      : '¿Estás seguro de cancelar esta clase? Al cancelar con menos de 1 hora de antelación, no se generará recuperación.';

    if (!await this.confirmation.confirm({
      titulo: 'Cancelar clase',
      mensaje: mensajeConfirmacion,
      tipo: 'danger',
      textoConfirmar: 'Cancelar clase'
    })) {
      return;
    }

    this.guardando.set(true);
    this.error.set(null);

    try {
      const uid = this.userId();
      if (!uid) return;

      const { data, error } = await supabase().rpc('cancelar_reserva', {
        p_usuario_id: uid,
        p_reserva_id: reservaId,
        p_generar_recuperacion: generarRecuperacion,
      });

      if (error) {
        this.error.set('Error al cancelar la clase: ' + error.message);
        return;
      }

      if (data && data.length > 0) {
        const resultado = data[0];
        if (resultado.ok) {
          // ÉXITO: Mostrar Modal de Feedback
          const mensajeFeedback = generarRecuperacion
            ? (resultado.mensaje || 'Reserva cancelada correctamente. Se ha generado una recuperación.')
            : 'Clase cancelada correctamente. No se ha generado recuperación al cancelar con menos de 1 hora de antelación.';

          await this.confirmation.confirm({
            titulo: 'Clase cancelada',
            mensaje: mensajeFeedback,
            tipo: 'info',
            textoConfirmar: 'Entendido',
            textoCancelar: '' // Esto oculta el botón de cancelar
          });

          // Registrar en auditoría
          this.audit.registrarCambio(
            'cliente_cancel_reserva',
            uid,
            this.auth.usuario()?.nombre || 'Cliente',
            `Reserva cancelada por cliente: ${sesion?.hora || ''} ${sesion?.modalidad || ''} (${dia?.fecha ? dia.fecha.split('-').reverse().join('/') : ''})${generarRecuperacion ? '' : ' — sin recuperación (< 1h)'}`,
            { reserva_id: reservaId, hora: sesion?.hora, modalidad: sesion?.modalidad, fecha: dia?.fecha, con_recuperacion: generarRecuperacion }
          );

          // SEND PUSH TO WAITLIST IF ANYONE WAS NOTIFIED
          let usersToNotify = resultado.usuarios_notificados;
          if (typeof usersToNotify === 'string') {
            usersToNotify = usersToNotify.replace(/[{}]/g, '').split(',').map((s: string) => s.trim()).filter(Boolean);
          }
          if (usersToNotify?.length > 0) {
            for (const notifUid of usersToNotify) {
              try {
                await enviarHuecoDisponibleUsuario(
                  {
                    usuario_id: notifUid,
                    data: {
                      modalidad: sesion?.modalidad || '',
                      fecha: dia?.fecha ? dia.fecha.split('-').reverse().join('/') : '',
                      hora: sesion?.hora || '',
                      url: `/calendario?sesion=${sesion?.id}`
                    }
                  },
                  `hueco_disponible cancelar reserva ${notifUid}`,
                );
              } catch (pushErr) {
                console.warn('[Push] Error enviando push hueco_disponible:', pushErr);
              }
            }
          }

          this.diaSeleccionado.set(null);
          await this.cargarCalendario();
        } else {
          this.error.set(resultado.mensaje);
        }
      }
    } catch (err) {
      console.error('Error:', err);
      this.error.set('Error al cancelar la clase.');
    } finally {
      this.guardando.set(false);
    }
  }

  abrirModalCancelarAdmin(reserva: ReservaCalendario) {
    if (reserva.estado === 'en_espera') {
      this.quitarListaEsperaAdmin(reserva);
      return;
    }
    this.reservaACancelarAdmin.set(reserva);
    this.mostrarModalCancelarAdmin.set(true);
  }

  async quitarListaEsperaAdmin(reserva: ReservaCalendario) {
    if (!await this.confirmation.confirm({
      titulo: 'Quitar de espera',
      mensaje: `¿Seguro que quieres quitar a ${reserva.usuario_nombre} de la lista de espera?`,
      tipo: 'warning',
      textoConfirmar: 'Quitar'
    })) return;

    this.guardando.set(true);
    try {
      const { error } = await supabase()
        .from('lista_espera')
        .delete()
        .eq('usuario_id', reserva.usuario_id)
        .eq('sesion_id', reserva.sesion_id);

      if (error) throw error;

      this.mensajeExito.set('Usuario quitado de la lista de espera.');
      setTimeout(() => this.mensajeExito.set(null), 3000);

      await this.cargarCalendario();
      const diaSeleccionadoActual = this.diaSeleccionado();
      if (diaSeleccionadoActual) {
        const diaActualizado = this.diasCalendario().find(d => d.fecha === diaSeleccionadoActual.fecha);
        if (diaActualizado) {
          this.diaSeleccionado.set(diaActualizado);
        }
      }
    } catch (e: any) {
      this.error.set(e.message || 'Error al quitar de lista de espera.');
    } finally {
      this.guardando.set(false);
    }
  }

  cerrarModalCancelarAdmin() {
    this.mostrarModalCancelarAdmin.set(false);
    this.reservaACancelarAdmin.set(null);
  }

  // === CERRAR / REABRIR GRUPO (ADMIN) ===

  abrirModalCerrarGrupo(grupo: GrupoSesion) {
    if (grupo.sesion_id == null) return;
    this.grupoACerrar.set(grupo);
    this.mostrarModalCerrarGrupo.set(true);
  }

  cerrarModalCerrarGrupo() {
    this.mostrarModalCerrarGrupo.set(false);
    this.grupoACerrar.set(null);
  }

  /**
   * Cierra un grupo puntual: cancela las reservas activas (reutilizando
   * cancelar_reserva_admin, con/sin recuperación según futura) y marca la
   * sesión como cancelada para que deje de ser reservable en toda la app.
   */
  async cerrarGrupo(generarRecuperacion: boolean) {
    const grupo = this.grupoACerrar();
    const dia = this.diaSeleccionado();
    if (!grupo || grupo.sesion_id == null || !dia) return;

    this.cerrandoGrupo.set(true);
    this.error.set(null);

    const sesionId = grupo.sesion_id;
    const modalidad = this.tipoGrupoSeleccionado();
    const fechaFmt = dia.fecha.split('-').reverse().join('/');
    const esFutura = this.esSesionFutura(dia.fecha, grupo.hora);

    try {
      const client = supabase();

      // 1. Reservas activas de la sesión
      const { data: reservasActivas, error: errReservas } = await client
        .from('reservas')
        .select('id, usuario_id')
        .eq('sesion_id', sesionId)
        .eq('estado', 'activa');
      if (errReservas) throw errReservas;

      let canceladas = 0;
      let recuperacionesGeneradas = 0;

      for (const r of (reservasActivas || [])) {
        const generarRecuperacionReserva = generarRecuperacion && esFutura;
        const tituloNotif = '🚫 Grupo cancelado';
        const mensajeNotif = `Tu clase del ${fechaFmt} a las ${grupo.hora} ha sido cancelada por el centro.${generarRecuperacionReserva ? ' Se ha generado una recuperación.' : ''}`;

        const { data, error } = await client.rpc('cancelar_reserva_admin', {
          p_reserva_id: r.id,
          p_generar_recuperacion: generarRecuperacionReserva,
          p_titulo_notif: tituloNotif,
          p_mensaje_notif: mensajeNotif,
        });

        if (!error && data && data.length > 0 && data[0].ok) {
          canceladas++;
          if (generarRecuperacionReserva) recuperacionesGeneradas++;
          try {
            await enviarPushUsuario(
              {
                usuario_id: r.usuario_id,
                tipo: 'cancelacion',
                data: { titulo: tituloNotif, fecha: fechaFmt, hora: grupo.hora },
              },
              `cancelacion cierre grupo ${r.usuario_id}`,
            );
          } catch (e) {
            console.warn('[Push] Error enviando push cierre grupo:', e);
          }
        }
      }

      // 2. Marcar la sesión como cancelada (oculta el grupo de las reservas)
      const { error: errSesion } = await client.rpc('set_sesion_cancelada', {
        p_sesion_id: sesionId,
        p_cancelada: true,
        p_motivo: 'Grupo cerrado por el admin',
      });
      if (errSesion) throw errSesion;

      // 3. Auditoría
      this.audit.registrarCambio(
        'admin_cerrar_grupo',
        '',
        '',
        `Grupo cerrado por admin: ${grupo.hora} ${modalidad} (${fechaFmt}) — ${canceladas} reserva(s) cancelada(s)${recuperacionesGeneradas > 0 ? `, ${recuperacionesGeneradas} recuperación(es)` : ''}`,
        { sesion_id: sesionId, hora: grupo.hora, modalidad, fecha: dia.fecha, reservas_canceladas: canceladas, con_recuperacion: generarRecuperacion && esFutura },
      );

      let msg = `Grupo de las ${grupo.hora} cerrado.`;
      if (canceladas > 0) msg += ` Se cancelaron ${canceladas} reserva${canceladas > 1 ? 's' : ''}.`;
      if (recuperacionesGeneradas > 0) msg += ` ${recuperacionesGeneradas} recuperación${recuperacionesGeneradas > 1 ? 'es' : ''}.`;
      this.mensajeExito.set(msg);
      setTimeout(() => this.mensajeExito.set(null), 4000);

      this.cerrarModalCerrarGrupo();
      await this.refrescarTrasCambioGrupo();
    } catch (err) {
      console.error('Error cerrando grupo:', err);
      this.error.set('Error al cerrar el grupo: ' + ((err as Error)?.message || 'desconocido'));
    } finally {
      this.cerrandoGrupo.set(false);
    }
  }

  /**
   * Reabre un grupo cerrado (cancelada = false). No restaura reservas canceladas.
   */
  async reabrirGrupo(grupo: GrupoSesion) {
    const dia = this.diaSeleccionado();
    if (!grupo || grupo.sesion_id == null || !dia) return;

    if (!await this.confirmation.confirm({
      titulo: 'Reabrir grupo',
      mensaje: `¿Reabrir el grupo de las ${grupo.hora}? Volverá a estar disponible para reservar. Las reservas que se cancelaron no se restauran.`,
      tipo: 'info',
      textoConfirmar: 'Reabrir',
    })) return;

    this.cerrandoGrupo.set(true);
    this.error.set(null);

    try {
      const { error } = await supabase().rpc('set_sesion_cancelada', {
        p_sesion_id: grupo.sesion_id,
        p_cancelada: false,
        p_motivo: null,
      });
      if (error) throw error;

      this.audit.registrarCambio(
        'admin_reabrir_grupo',
        '',
        '',
        `Grupo reabierto por admin: ${grupo.hora} ${this.tipoGrupoSeleccionado()} (${dia.fecha.split('-').reverse().join('/')})`,
        { sesion_id: grupo.sesion_id, hora: grupo.hora, fecha: dia.fecha },
      );

      this.mensajeExito.set(`Grupo de las ${grupo.hora} reabierto.`);
      setTimeout(() => this.mensajeExito.set(null), 3000);

      await this.refrescarTrasCambioGrupo();
    } catch (err) {
      console.error('Error reabriendo grupo:', err);
      this.error.set('Error al reabrir el grupo: ' + ((err as Error)?.message || 'desconocido'));
    } finally {
      this.cerrandoGrupo.set(false);
    }
  }

  // Recarga el calendario y refresca el día y las sesiones del modal abierto.
  private async refrescarTrasCambioGrupo() {
    await this.cargarCalendario();
    const diaSel = this.diaSeleccionado();
    const tipo = this.tipoGrupoSeleccionado();
    if (diaSel) {
      const diaActualizado = this.diasCalendario().find(d => d.fecha === diaSel.fecha);
      if (diaActualizado) this.diaSeleccionado.set(diaActualizado);
      if (tipo) await this.cargarSesionesDiaModalidadAdmin(diaSel.fecha, tipo);
    }
  }

  async cancelarReservaAdmin(generarRecuperacion: boolean) {
    const reserva = this.reservaACancelarAdmin();
    if (!reserva) return;

    this.cancelandoAdmin.set(true);
    this.error.set(null);

    try {
      const dia = this.diaSeleccionado();
      const generarRecuperacionEfectiva =
        generarRecuperacion && this.esSesionFutura(dia?.fecha, reserva.hora);

      const { data, error } = await supabase().rpc('cancelar_reserva_admin', {
        p_reserva_id: reserva.id,
        p_generar_recuperacion: generarRecuperacionEfectiva
      });

      if (error) {
        console.error('Error RPC:', error);
        this.error.set('Error al cancelar la reserva: ' + error.message);
        return;
      }

      if (data && data.length > 0 && data[0].ok) {
        this.mensajeExito.set(data[0].mensaje);
        setTimeout(() => this.mensajeExito.set(null), 3000);

        // Registrar en auditoría
        this.audit.registrarCambio(
          'admin_cancel_reserva',
          reserva.usuario_id,
          reserva.usuario_nombre,
          `Reserva cancelada por admin: ${reserva.hora} ${reserva.modalidad} (${dia?.fecha ? dia.fecha.split('-').reverse().join('/') : ''})${generarRecuperacionEfectiva ? ' — con recuperación' : ' — sin recuperación'}`,
          { reserva_id: reserva.id, sesion_id: reserva.sesion_id, hora: reserva.hora, modalidad: reserva.modalidad, fecha: dia?.fecha, con_recuperacion: generarRecuperacionEfectiva }
        );

        this.cerrarModalCancelarAdmin();

        // Enviar push notification a TODOS los de la lista de espera
        let usersToNotify = data[0].usuarios_notificados;
        if (typeof usersToNotify === 'string') {
          usersToNotify = usersToNotify.replace(/[{}]/g, '').split(',').map((s: string) => s.trim()).filter(Boolean);
        }
        if (usersToNotify?.length > 0) {
          for (const notifUid of usersToNotify) {
            try {
              await enviarHuecoDisponibleUsuario(
                {
                  usuario_id: notifUid,
                  data: {
                    modalidad: reserva.modalidad || '',
                    fecha: dia?.fecha ? dia.fecha.split('-').reverse().join('/') : '',
                    hora: reserva.hora || '',
                    url: `/calendario?sesion=${reserva.sesion_id}`
                  }
                },
                `hueco_disponible admin ${notifUid}`,
              );
            } catch (pushErr) {
              console.warn('[Push] Error enviando push hueco_disponible admin:', pushErr);
            }
          }
        }

        // Enviar push notification al usuario afectado
        try {
          await enviarPushUsuario(
            {
              usuario_id: reserva.usuario_id,
              tipo: 'cancelacion',
              data: {
                fecha: dia?.fecha ? dia.fecha.split('-').reverse().join('/') : '',
                hora: reserva.hora
              }
            },
            `cancelacion admin ${reserva.usuario_id}`,
          );
        } catch (pushErr) {
          console.warn('[Push] Error enviando push cancelación admin:', pushErr);
        }

        // Recargar calendario para reflejar los cambios
        await this.cargarCalendario();
        // Cerrar el modal del día también
        this.diaSeleccionado.set(null);
      } else {
        this.error.set(data?.[0]?.mensaje || 'Error al cancelar la reserva');
      }
    } catch (err) {
      console.error('Error:', err);
      this.error.set('Error inesperado al cancelar la reserva');
    } finally {
      this.cancelandoAdmin.set(false);
    }
  }

  // === AGREGAR USUARIO A SESIÓN (ADMIN) ===
  async abrirModalAgregarUsuario() {
    const dia = this.diaSeleccionado();
    const tipoGrupo = this.tipoGrupoSeleccionado();
    if (!dia || !tipoGrupo) return;

    this.error.set(null);
    this.cargandoUsuariosAgregar.set(true);
    this.mostrarModalAgregarUsuario.set(true);
    this.sesionSeleccionadaParaAgregar.set(null);
    this.usuarioSeleccionadoParaAgregar.set(null);

    try {
      // 1. Cargar sesiones del día para el tipo de grupo seleccionado
      const { data: sesiones, error: sesError } = await supabase()
        .from('sesiones')
        .select('id, hora, modalidad, capacidad')
        .eq('fecha', dia.fecha)
        .eq('modalidad', tipoGrupo)
        .eq('cancelada', false)
        .order('hora');

      if (sesError) throw sesError;

      // 2. Obtener ocupación de cada sesión
      const sesionIds = sesiones?.map(s => s.id) || [];
      let ocupacionMap = new Map<number, number>();

      if (sesionIds.length > 0) {
        const { data: reservas } = await supabase()
          .from('reservas')
          .select('sesion_id')
          .in('sesion_id', sesionIds)
          .eq('estado', 'activa');

        if (reservas) {
          for (const r of reservas) {
            ocupacionMap.set(r.sesion_id, (ocupacionMap.get(r.sesion_id) || 0) + 1);
          }
        }
      }

      this.sesionesDelDiaAdmin.set((sesiones || []).map(s => ({
        id: s.id,
        hora: s.hora.slice(0, 5),
        modalidad: s.modalidad,
        capacidad: s.capacidad,
        ocupadas: ocupacionMap.get(s.id) || 0
      })));

      // 3. Cargar usuarios del grupo correspondiente
      await this.cargarUsuariosParaAgregar(tipoGrupo);
    } catch (err) {
      console.error('Error:', err);
      this.error.set('Error al cargar datos para agregar usuario');
    } finally {
      this.cargandoUsuariosAgregar.set(false);
    }
  }

  async cargarUsuariosParaAgregar(modalidad: 'focus' | 'reducido') {
    try {
      // Buscar usuarios cuyo plan es del tipo correspondiente o híbrido
      const { data: planes, error: planError } = await supabase()
        .from('plan_usuario')
        .select('usuario_id, tipo_grupo')
        .eq('activo', true)
        .or(`tipo_grupo.eq.${modalidad},tipo_grupo.eq.hibrido`);

      if (planError) throw planError;
      if (!planes || planes.length === 0) {
        this.usuariosDisponiblesParaAgregar.set([]);
        return;
      }

      const userIds = planes.map(p => p.usuario_id);

      // Obtener info de usuarios
      const { data: usuarios, error: usrError } = await supabase()
        .from('usuarios')
        .select('id, nombre, telefono')
        .in('id', userIds)
        .eq('activo', true)
        .order('nombre');

      if (usrError) throw usrError;

      this.usuariosDisponiblesParaAgregar.set(usuarios || []);
    } catch (err) {
      console.error('Error cargando usuarios:', err);
      this.usuariosDisponiblesParaAgregar.set([]);
    }
  }

  cerrarModalAgregarUsuario() {
    this.mostrarModalAgregarUsuario.set(false);
    this.sesionSeleccionadaParaAgregar.set(null);
    this.usuarioSeleccionadoParaAgregar.set(null);
    this.usuariosDisponiblesParaAgregar.set([]);
    this.sesionesDelDiaAdmin.set([]);
  }

  // Usuarios filtrados para la sesión seleccionada (excluye los que ya tienen reserva)
  usuariosFiltradosParaSesion = computed(() => {
    const sesionId = this.sesionSeleccionadaParaAgregar();
    const usuarios = this.usuariosDisponiblesParaAgregar();
    const dia = this.diaSeleccionado();

    if (!sesionId || !dia) return usuarios;

    // Obtener usuarios que ya tienen reserva activa en esta sesión
    const usuariosEnSesion = new Set(
      dia.reservas
        .filter(r => r.sesion_id === sesionId && r.estado === 'activa')
        .map(r => r.usuario_id)
    );

    return usuarios.filter(u => !usuariosEnSesion.has(u.id));
  });

  async agregarUsuarioASesion() {
    const sesionId = this.sesionSeleccionadaParaAgregar();
    const usuarioId = this.usuarioSeleccionadoParaAgregar();

    if (!sesionId || !usuarioId) {
      this.error.set('Selecciona una sesión y un usuario');
      return;
    }

    this.agregandoUsuario.set(true);
    this.error.set(null);

    try {
      // Verificar si ya existe una reserva (sea activa o cancelada)
      const { data: existente, error: checkError } = await supabase()
        .from('reservas')
        .select('id, estado')
        .eq('sesion_id', sesionId)
        .eq('usuario_id', usuarioId)
        .maybeSingle();

      if (checkError) throw checkError;

      if (existente) {
        if (existente.estado === 'activa') {
          this.error.set('Este usuario ya tiene una reserva activa en esta sesión');
          return;
        } else {
          // Si existe pero está cancelada, la reactivamos en lugar de insertar (evita error de duplicado)
          const { error: updateError } = await supabase()
            .from('reservas')
            .update({
              estado: 'activa',
              es_recuperacion: false,
              es_desde_horario_fijo: false,
              cancelada_en: null,
              cancelada_correctamente: null
            })
            .eq('id', existente.id);

          if (updateError) throw updateError;
        }
      } else {
        // No existe reserva previa, creamos una nueva
        const { error: insertError } = await supabase()
          .from('reservas')
          .insert({
            sesion_id: sesionId,
            usuario_id: usuarioId,
            estado: 'activa',
            es_recuperacion: false,
            es_desde_horario_fijo: false
          });

        if (insertError) throw insertError;
      }

      // Registrar en auditoría
      const dia = this.diaSeleccionado();
      const sesionInfo = this.sesionesDelDiaAdmin().find(s => s.id === sesionId);
      const usuarioInfo = this.usuariosDisponiblesParaAgregar().find(u => u.id === usuarioId);
      this.audit.registrarCambio(
        'admin_add_sesion',
        usuarioId,
        usuarioInfo?.nombre || 'Usuario',
        `Añadido a sesión: ${sesionInfo?.hora || ''} ${sesionInfo?.modalidad || ''} (${dia?.fecha ? dia.fecha.split('-').reverse().join('/') : ''})`,
        { sesion_id: sesionId, hora: sesionInfo?.hora, modalidad: sesionInfo?.modalidad, fecha: dia?.fecha }
      );

      this.mensajeExito.set('Usuario añadido correctamente a la sesión');
      setTimeout(() => this.mensajeExito.set(null), 3000);
      this.cerrarModalAgregarUsuario();

      // Recargar calendario para reflejar cambios
      await this.cargarCalendario();
      this.diaSeleccionado.set(null);
    } catch (err: any) {
      console.error('Error al añadir usuario a la sesión:', err);
      this.error.set(err.message || 'Error al añadir usuario a la sesión');
    } finally {
      this.agregandoUsuario.set(false);
    }
  }

  volver() {
    this.router.navigateByUrl('/dashboard');
  }

  // === MÉTODOS PANEL HORARIOS SEMANALES ===

  togglePanelHorarios() {
    const nuevoEstado = !this.panelHorariosExpandido();
    this.panelHorariosExpandido.set(nuevoEstado);

    // Cargar horarios si se expande y no están cargados
    if (nuevoEstado && this.horariosPlantilla().length === 0) {
      this.cargarHorarios();
    }
  }

  async cargarHorarios() {
    this.cargandoHorarios.set(true);
    try {
      const { data, error } = await supabase()
        .from('horarios_disponibles')
        .select('*')
        .order('dia_semana')
        .order('hora');

      if (error) throw error;

      this.horariosPlantilla.set((data || []).map(h => ({
        id: h.id,
        dia_semana: h.dia_semana,
        hora: h.hora.slice(0, 5), // Formato HH:MM
        modalidad: h.modalidad as 'focus' | 'reducido',
        capacidad_maxima: h.capacidad_maxima,
        activo: h.activo
      })));
    } catch (err) {
      console.error('Error cargando horarios:', err);
      this.error.set('Error al cargar los horarios');
    } finally {
      this.cargandoHorarios.set(false);
    }
  }

  abrirFormularioHorario(diaSemana: number) {
    this.horarioEditando.set(null);
    this.formularioHorario.set({
      dia_semana: diaSemana,
      hora: '09:00',
      modalidad: 'focus',
      capacidad_maxima: 3
    });
    this.mostrarFormularioHorario.set(true);
  }

  editarHorario(horario: HorarioDisponible) {
    this.horarioEditando.set(horario);
    this.formularioHorario.set({
      dia_semana: horario.dia_semana,
      hora: horario.hora,
      modalidad: horario.modalidad,
      capacidad_maxima: horario.capacidad_maxima
    });
    this.mostrarFormularioHorario.set(true);
  }

  cerrarFormularioHorario() {
    this.mostrarFormularioHorario.set(false);
    this.horarioEditando.set(null);
  }

  actualizarCampoHorario(campo: 'dia_semana' | 'hora' | 'modalidad' | 'capacidad_maxima', valor: any) {
    this.formularioHorario.update(f => ({ ...f, [campo]: valor }));
  }

  actualizarHora(nuevaHora: string) {
    const minutos = this.minutosFormulario();
    this.actualizarCampoHorario('hora', `${nuevaHora}:${minutos}`);
  }

  actualizarMinutos(nuevosMinutos: string) {
    const hora = this.horaFormulario();
    this.actualizarCampoHorario('hora', `${hora}:${nuevosMinutos}`);
  }

  async guardarHorario() {
    const form = this.formularioHorario();
    const editando = this.horarioEditando();

    this.guardandoHorario.set(true);
    this.error.set(null);

    try {
      if (editando) {
        // Update
        const { error } = await supabase()
          .from('horarios_disponibles')
          .update({
            dia_semana: form.dia_semana,
            hora: form.hora,
            modalidad: form.modalidad,
            capacidad_maxima: form.capacidad_maxima
          })
          .eq('id', editando.id);

        if (error) throw error;

        // Si se actualiza, también deberíamos intentar sincronizar (crear nuevas si cambió hora/día)
        // Por simplicidad, tratamos como nuevo para "rellenar huecos"
        await this.sincronizarHorarioConSesiones({ ...editando, ...form, activo: true });

      } else {
        // Antes de insertar, comprobar si ya existe (aunque esté inactivo) para evitar error de constraint unique
        const { data: existente } = await supabase()
          .from('horarios_disponibles')
          .select('id')
          .eq('dia_semana', form.dia_semana)
          .eq('hora', form.hora)
          .eq('modalidad', form.modalidad)
          .maybeSingle();

        if (existente) {
          // Si existe, lo reactivamos y actualizamos
          const { error: updateError } = await supabase()
            .from('horarios_disponibles')
            .update({
              capacidad_maxima: form.capacidad_maxima,
              activo: true
            })
            .eq('id', existente.id);

          if (updateError) throw updateError;

          // Sincronizar con ID existente
          await this.sincronizarHorarioConSesiones({ ...form, id: existente.id, activo: true });

        } else {
          // Insert normal si no existe
          const { data, error } = await supabase()
            .from('horarios_disponibles')
            .insert({
              dia_semana: form.dia_semana,
              hora: form.hora,
              modalidad: form.modalidad,
              capacidad_maxima: form.capacidad_maxima,
              activo: true
            })
            .select()
            .single();

          if (error) throw error;

          if (data) {
            await this.sincronizarHorarioConSesiones(data);
          }
        }
      }

      await this.cargarHorarios();
      this.cerrarFormularioHorario();

      // Finalmente, regenerar reservas futuras para todos los usuarios
      // Esto asegura que si el cambio de horario afecta a usuarios existentes, se actualicen sus reservas
      const syncResult = await regenerarReservasFuturas(supabase());

      this.mensajeExito.set(`Horario guardado correctamente. ${formatearResultadoReservas(syncResult)}`);
      setTimeout(() => this.mensajeExito.set(null), 3000);

    } catch (e: any) {
      console.error('Error guardando horario:', e);
      this.error.set('Error al guardar horario: ' + e.message);
    } finally {
      this.guardandoHorario.set(false);
    }
  }

  // Sincroniza un horario plantilla con las sesiones reales de los meses abiertos
  private async sincronizarHorarioConSesiones(horario: HorarioDisponible) {
    if (!horario.activo) return;

    try {
      // 1. Obtener meses abiertos (agenda_mes)
      const { data: mesesAbiertos, error: errorMeses } = await supabase()
        .from('agenda_mes')
        .select('*')
        .eq('abierto', true);

      if (errorMeses || !mesesAbiertos || mesesAbiertos.length === 0) {
        console.log('No hay meses abiertos para sincronizar');
        return;
      }

      const sesionesAInsertar: any[] = [];
      const fechaActual = new Date();
      fechaActual.setHours(0, 0, 0, 0);

      // 2. Para cada mes abierto, buscar los días correspondientes
      for (const mesAgenda of mesesAbiertos) {
        const anio = mesAgenda.anio;
        const mes = mesAgenda.mes; // 1-12

        const primerDia = new Date(anio, mes - 1, 1);
        const ultimoDia = new Date(anio, mes, 0);

        // Iterar días del mes
        for (let d = new Date(primerDia); d <= ultimoDia; d.setDate(d.getDate() + 1)) {
          // d.getDay(): 0=Dom, 1=Lun, 2=Mar, 3=Mié, 4=Jue, 5=Vie, 6=Sáb
          // horario.dia_semana en BD: 1=Lun, 2=Mar, 3=Mié, 4=Jue, 5=Vie
          // Para convertir getDay() a formato BD: si getDay()=0 (Dom)->7, sino getDay()
          let diaSemanaISO = d.getDay();
          if (diaSemanaISO === 0) diaSemanaISO = 7; // Domingo = 7

          if (diaSemanaISO === horario.dia_semana) {
            // Solo fechas futuras o de hoy
            if (d < fechaActual) continue;

            const fechaStr = this.formatearFechaISO(d);

            // Campos correctos de la tabla sesiones: fecha, hora, modalidad, capacidad, cancelada
            sesionesAInsertar.push({
              fecha: fechaStr,
              hora: horario.hora,
              modalidad: horario.modalidad,
              capacidad: horario.capacidad_maxima,
              cancelada: false
            });
          }
        }
      }

      if (sesionesAInsertar.length === 0) {
        console.log('No hay sesiones nuevas para crear');
        return;
      }

      // 3. Buscar sesiones existentes para evitar duplicados
      const fechas = sesionesAInsertar.map(s => s.fecha);
      const hora = horario.hora;

      const { data: existentes } = await supabase()
        .from('sesiones')
        .select('fecha, hora, modalidad')
        .in('fecha', fechas)
        .eq('hora', hora)
        .eq('modalidad', horario.modalidad);

      const existentesSet = new Set(existentes?.map(s => `${s.fecha}_${s.hora}_${s.modalidad}`));

      const paraInsertar = sesionesAInsertar.filter(s =>
        !existentesSet.has(`${s.fecha}_${s.hora}_${s.modalidad}`)
      );

      if (paraInsertar.length > 0) {
        const { error: insertError } = await supabase()
          .from('sesiones')
          .insert(paraInsertar);

        if (insertError) {
          console.error('Error sincronizando sesiones:', insertError);
        } else {
          console.log(`Sincronizadas ${paraInsertar.length} nuevas sesiones para el horario día ${horario.dia_semana} ${horario.hora}`);
        }
      } else {
        console.log('Todas las sesiones ya existían');
      }

    } catch (err) {
      console.error('Error en sincronización de sesiones:', err);
    }
  }

  private formatearFechaISO(date: Date): string {
    const year = date.getFullYear();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  // Borra un horario de la plantilla semanal. Todo el trabajo sucio (cancelar
  // sesiones y reservas futuras, vaciar listas de espera, quitar el turno del
  // horario base de los alumnos y borrar la fila) lo hace el RPC
  // eliminar_horario en UNA transacción: antes eran 5 peticiones sueltas y la
  // última fallaba siempre por la FK de horario_fijo_usuario, dejando datos a
  // medias. Aquí solo orquestamos: impacto → confirmaciones → recuperaciones →
  // borrado.
  async eliminarHorario(horario: HorarioDisponible) {
    if (!this.esAdmin()) return;

    const client = supabase();
    const diaLabel = this.diasSemanaLabels[horario.dia_semana - 1] ?? '';
    this.error.set(null);

    // 1. Impacto real, calculado por el mismo RPC que hará el borrado: lo que se
    //    avisa y lo que se ejecuta salen de la misma consulta.
    let impacto: EliminarHorarioResultado | undefined;
    try {
      const { data, error } = await client.rpc('eliminar_horario', {
        p_horario_id: horario.id,
        p_dry_run: true,
      });

      if (error) throw error;
      impacto = (data || [])[0] as EliminarHorarioResultado | undefined;

      if (!impacto?.ok) {
        this.error.set(impacto?.mensaje || 'No se pudo comprobar el horario.');
        await this.cargarHorarios();
        return;
      }
    } catch (err: any) {
      console.error('Error comprobando el impacto del horario:', err);
      this.error.set('Error al comprobar el horario: ' + (err?.message || 'error desconocido'));
      return;
    }

    const alumnos = Array.isArray(impacto.usuarios_fijos) ? impacto.usuarios_fijos : [];
    const reservas = Array.isArray(impacto.reservas_afectadas) ? impacto.reservas_afectadas : [];
    const numSesiones = impacto.sesiones_canceladas || 0;

    // 2. La pregunta de las recuperaciones va ANTES del diálogo destructivo, para
    //    que el último paso sea el de confirmar y cerrar/ESC siempre signifique
    //    abortar, nunca "bórralo sin recuperaciones".
    const recuperables = reservas.filter(r => r.es_futura).length;
    let generarRecuperaciones = false;
    if (reservas.length > 0) {
      generarRecuperaciones = await this.confirmation.confirm({
        titulo: 'Recuperaciones',
        mensaje: `Este turno tiene ${reservas.length} reserva${reservas.length > 1 ? 's' : ''} sin cancelar. ¿Generar una recuperación por cada clase que pierden los alumnos?${recuperables < reservas.length ? ` Solo ${recuperables} la generarían: el resto son clases que ya han empezado.` : ''}`,
        tipo: 'info',
        textoConfirmar: 'Sí, generar',
        textoCancelar: 'No generar',
      });
    }

    // 3. Confirmación final con las cifras concretas del impacto.
    const partes: string[] = [
      `Vas a eliminar el turno de las ${horario.hora} (${horario.modalidad}) del ${diaLabel}.`,
    ];

    if (alumnos.length > 0) {
      partes.push(
        `Dejará de ser horario fijo de ${alumnos.length} alumno${alumnos.length > 1 ? 's' : ''}: ${alumnos.map(a => a.nombre).join(', ')}.`,
      );
    }
    if (numSesiones > 0) {
      partes.push(`Se cancelarán ${numSesiones} sesión${numSesiones > 1 ? 'es' : ''} futura${numSesiones > 1 ? 's' : ''}.`);
    }
    if (reservas.length > 0) {
      partes.push(
        `Se cancelarán ${reservas.length} reserva${reservas.length > 1 ? 's' : ''} ${generarRecuperaciones ? `y se generarán ${recuperables} recuperación${recuperables === 1 ? '' : 'es'}` : 'SIN generar recuperación'}.`,
      );
    }
    if (alumnos.length === 0 && numSesiones === 0 && reservas.length === 0) {
      partes.push('No afecta a ningún alumno ni a ninguna sesión futura.');
    }
    partes.push('El histórico de clases pasadas se conserva. La acción no se puede deshacer.');

    if (!await this.confirmation.confirm({
      titulo: 'Eliminar horario',
      mensaje: partes.join(' '),
      tipo: 'danger',
      textoConfirmar: 'Eliminar',
    })) {
      return;
    }

    this.guardandoHorario.set(true);

    try {
      // 4. El borrado atómico: sesiones, reservas, recuperaciones, lista de
      //    espera, horarios fijos y el turno, todo en una transacción.
      const { data, error } = await client.rpc('eliminar_horario', {
        p_horario_id: horario.id,
        p_generar_recuperaciones: generarRecuperaciones,
      });

      if (error) throw error;

      const resultado = (data || [])[0] as EliminarHorarioResultado | undefined;
      if (!resultado?.ok) {
        throw new Error(resultado?.mensaje || 'El horario no se pudo eliminar.');
      }

      // 5. Auditoría: guardamos a quién afectaba para poder rehacerlo a mano.
      this.audit.registrarCambio(
        'admin_eliminar_horario',
        '',
        '',
        `Horario eliminado por admin: ${horario.hora} ${horario.modalidad} (${diaLabel}) — ${resultado.horarios_fijos_borrados} alumno(s) sin turno fijo, ${resultado.sesiones_canceladas} sesión(es) y ${resultado.reservas_canceladas} reserva(s) canceladas${generarRecuperaciones ? `, ${resultado.recuperaciones_generadas} con recuperación` : ' sin recuperación'}${resultado.creditos_devueltos > 0 ? `, ${resultado.creditos_devueltos} crédito(s) devuelto(s)` : ''}`,
        {
          horario: impacto.horario,
          alumnos,
          reservas: reservas,
          sesiones_canceladas: resultado.sesiones_canceladas,
          reservas_canceladas: resultado.reservas_canceladas,
          con_recuperacion: generarRecuperaciones,
          recuperaciones_generadas: resultado.recuperaciones_generadas,
          creditos_devueltos: resultado.creditos_devueltos,
        },
      );

      this.mensajeExito.set(resultado.mensaje);
      setTimeout(() => this.mensajeExito.set(null), 5000);

      await this.cargarHorarios();
      await this.cargarCalendario(); // Recargar calendario para reflejar cambios
    } catch (err: any) {
      console.error('Error eliminando horario:', err);
      this.error.set('Error al eliminar el horario: ' + (err?.message || 'error desconocido'));
    } finally {
      this.guardandoHorario.set(false);
    }
  }

  getCapacidadDefault(modalidad: 'focus' | 'reducido'): number {
    return modalidad === 'focus' ? 3 : 8;
  }
}
