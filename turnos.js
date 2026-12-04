// ============================================================================
// TURNOS.JS — Agenda de servicios + modo híbrido (ventas + turnos)
// Compatible con Firebase v9 compat y las reglas de Firestore de TU-TIENDA.
//
// Flujo:
//   1. El admin carga servicios (duración, precio estimado, rubro, agenda).
//   2. El cliente elige servicio, día y horario.
//   3. Se reserva con un candado atómico por bloque para que dos personas no
//      puedan tomar el mismo horario.
//   4. El turno nace "en espera de aprobación" (o "aprobado" si la tienda
//      tiene aprobación automática) y el admin lo va moviendo de estado.
// ============================================================================

let serviciosCatalogo = [];
let turnosAdminList = [];
let unsubServicios = null;
let unsubTurnosAdmin = null;
let turnosFiltroActual = "todos";
let turnosBusquedaActual = "";

const ESTADOS_TURNO = [
    { id: "en_espera", label: "En espera de aprobación", icon: "⏳", corto: "En espera" },
    { id: "aprobado",  label: "Aprobado / Confirmado",   icon: "✅", corto: "Aprobado" },
    { id: "en_proceso",label: "En proceso / Taller",     icon: "🔧", corto: "En proceso" },
    { id: "listo",     label: "Listo / Completado",      icon: "🎉", corto: "Listo" },
    { id: "rechazado", label: "Rechazado / Cancelado",   icon: "❌", corto: "Rechazado" }
];

const DIAS_SEMANA = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
const DIAS_SEMANA_LARGO = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];

// ==================== HELPERS DE FECHAS / CONFIG ====================

function configTurnos() {
    return (typeof STORE_CONFIG !== "undefined" && STORE_CONFIG && STORE_CONFIG.turnos) || {};
}

function modoTiendaActual() {
    return (typeof STORE_CONFIG !== "undefined" && STORE_CONFIG && STORE_CONFIG.storeMode) || "ventas";
}

function turnosHabilitados() {
    const modo = modoTiendaActual();
    return modo === "turnos" || modo === "hibrido";
}

function pad2(n) { return String(n).padStart(2, "0"); }

function ymdLocal(fecha) {
    const d = fecha instanceof Date ? fecha : new Date(fecha);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function fechaDesdeYMD(ymd) {
    const [y, m, d] = String(ymd || "").split("-").map(Number);
    return new Date(y, (m || 1) - 1, d || 1, 0, 0, 0, 0);
}

function hoyYMD() { return ymdLocal(new Date()); }

function diaSemanaDeYMD(ymd) { return fechaDesdeYMD(ymd).getDay(); }

function horaAMinutos(hhmm) {
    const [h, m] = String(hhmm || "09:00").split(":").map(Number);
    return (h * 60) + (m || 0);
}

function minutosAHora(totalMin) {
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return `${pad2(h)}:${pad2(m)}`;
}

function diasAtencion() {
    const cfg = configTurnos();
    const dias = Array.isArray(cfg.diasAtencion) ? cfg.diasAtencion.map(Number).filter(n => n >= 0 && n <= 6) : [];
    return dias.length ? dias : [0, 1, 2, 3, 4, 5, 6];
}

function diaHabilitado(ymd) {
    return diasAtencion().includes(diaSemanaDeYMD(ymd));
}

function proximoDiaHabilitado(desdeYMD) {
    let base = fechaDesdeYMD(desdeYMD || hoyYMD());
    for (let i = 0; i < 60; i++) {
        const ymd = ymdLocal(base);
        if (diaHabilitado(ymd)) return ymd;
        base.setDate(base.getDate() + 1);
    }
    return desdeYMD || hoyYMD();
}

function estadoTurnoInfo(estado) {
    return ESTADOS_TURNO.find(e => e.id === estado) || ESTADOS_TURNO[0];
}

function estadoInicialTurno() {
    return configTurnos().aprobacion === "automatica" ? "aprobado" : "en_espera";
}

function formatearFechaTurno(ymd) {
    if (!ymd) return "";
    const d = fechaDesdeYMD(ymd);
    return `${DIAS_SEMANA[d.getDay()]} ${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function monedaTurno(valor) {
    const cur = (STORE_CONFIG && STORE_CONFIG.currency) || "$";
    return `${cur}${Number(valor || 0).toLocaleString("es-AR")}`;
}

function bloquesDeTurno(horaInicio, duracionMin) {
    const intervalo = Math.max(5, Number(configTurnos().intervaloMin || 30));
    const inicio = horaAMinutos(horaInicio);
    const fin = inicio + Math.max(1, Number(duracionMin || 30));
    const bloques = [];
    for (let m = inicio; m < fin; m += intervalo) bloques.push(minutosAHora(m));
    if (!bloques.length) bloques.push(horaInicio);
    return bloques;
}

function idCandado(fecha, hora, agenda) {
    // El ID de documento no puede contener "/": normalizamos la agenda para
    // que nombres como "Juan / Mostrador" no rompan la reserva.
    const ag = String(agenda || "general").replace(/[^a-zA-Z0-9_-]/g, "_");
    return `${fecha}_${String(hora || "").replace(":", "")}_${ag}`;
}

// ==================== LISTENERS ====================

function iniciarListenersTurnos(esAdminActual) {
    if (typeof db === "undefined" || !db) return;

    // Los servicios son públicos: el catálogo de turnos los necesita siempre.
    if (!unsubServicios) {
        unsubServicios = db.collection("servicios").onSnapshot((snap) => {
            serviciosCatalogo = snap.docs.map(d => ({ id: d.id, ...d.data() }));
            renderCatalogoServicios();
            try { if (typeof renderAdmServicios === "function") renderAdmServicios(); } catch (_) {}
        }, (err) => console.warn("Servicios listener:", err && (err.code || err)));
    }

    if (esAdminActual) {
        if (!unsubTurnosAdmin) {
            unsubTurnosAdmin = db.collection("turnos")
                .orderBy("inicioTs", "desc")
                .limit(300)
                .onSnapshot((snap) => {
                    turnosAdminList = snap.docs.map(d => ({ id: d.id, ...d.data() }));
                    renderAdmTurnos();
                }, (err) => console.warn("Turnos admin listener:", err && (err.code || err)));
        }
    } else if (unsubTurnosAdmin) {
        unsubTurnosAdmin();
        unsubTurnosAdmin = null;
        turnosAdminList = [];
    }

    actualizarBotonMisTurnos();
    // Al cambiar de sesión (invitado / cliente / admin) se recalcula si la
    // sección de turnos debe mostrarse u ocultarse.
    try { renderCatalogoServicios(); } catch (_) {}
}

function detenerListenersTurnos() {
    if (unsubServicios) { unsubServicios(); unsubServicios = null; }
    if (unsubTurnosAdmin) { unsubTurnosAdmin(); unsubTurnosAdmin = null; }
}

function actualizarBotonMisTurnos() {
    const btn = document.getElementById("btnMisTurnos");
    if (btn) btn.style.display = turnosHabilitados() ? "" : "none";
}

// ==================== DISPONIBILIDAD Y RESERVA ====================

async function obtenerHorariosDisponibles(fecha, duracionMin = 30, agenda = "general") {
    const cfg = configTurnos();
    const horaApertura = cfg.horaInicio || "09:00";
    const horaCierre = cfg.horaFin || "19:00";
    const intervalo = Math.max(5, Number(cfg.intervaloMin || 30));
    const anticipacion = Math.max(0, Number(cfg.anticipacionMin || 0));

    const inicioDia = horaAMinutos(horaApertura);
    const finDia = horaAMinutos(horaCierre);

    // Se consulta solo por fecha (evita exigir un índice compuesto) y se
    // filtra la agenda en el cliente.
    const snap = await db.collection("turnos_ocupados").where("fecha", "==", fecha).get();
    const ocupados = new Set(
        snap.docs
            .map(d => d.data())
            .filter(d => (d.agenda || "general") === agenda)
            .map(d => d.hora)
    );

    const ahora = new Date();
    const esHoy = fecha === hoyYMD();
    const minAhora = (ahora.getHours() * 60) + ahora.getMinutes();

    const dur = Math.max(1, Number(duracionMin) || 30);
    const slots = [];
    for (let min = inicioDia; min + dur <= finDia; min += intervalo) {
        const hhmm = minutosAHora(min);
        // Un servicio largo ocupa varios bloques: el horario solo está libre
        // si TODOS sus bloques lo están (no alcanza con mirar el inicio).
        let disponible = true;
        for (let m = min; m < min + dur; m += intervalo) {
            if (ocupados.has(minutosAHora(m))) { disponible = false; break; }
        }
        if (esHoy && min < (minAhora + anticipacion)) disponible = false;
        slots.push({ hora: hhmm, disponible });
    }
    return slots;
}

async function reservarTurnoCliente(datos) {
    if (!turnosHabilitados()) throw new Error("Esta tienda no está tomando turnos.");
    if (STORE_CONFIG && STORE_CONFIG.pausada) throw new Error("La tienda no está recibiendo solicitudes en este momento.");
    if (typeof db === "undefined" || !db) throw new Error("Firebase todavía no está listo.");

    const {
        servicioId,
        servicioNombre,
        duracionMin = 30,
        precioEstimado = 0,
        fecha,
        horaInicio,
        nombre,
        telefono,
        detalleEquipo = "",
        agenda = "general",
        agregarAlCarritoHibrido = false
    } = datos;

    if (!fecha || !horaInicio) throw new Error("Seleccioná fecha y horario.");
    if (!nombre || !nombre.trim()) throw new Error("Ingresá tu nombre.");
    if (!telefono || !telefono.trim()) throw new Error("Ingresá tu teléfono / WhatsApp.");

    const fechaBase = fechaDesdeYMD(fecha);
    if (Number.isNaN(fechaBase.getTime())) throw new Error("La fecha elegida no es válida.");
    if (fecha < hoyYMD()) throw new Error("No podés reservar para una fecha pasada.");
    if (!diaHabilitado(fecha)) throw new Error("Ese día el local no atiende. Elegí otro día.");

    const cfg = configTurnos();
    const inicioMin = horaAMinutos(horaInicio);
    const finMin = inicioMin + Number(duracionMin);
    if (inicioMin < horaAMinutos(cfg.horaInicio || "09:00") || finMin > horaAMinutos(cfg.horaFin || "19:00")) {
        throw new Error("El horario elegido está fuera del horario de atención.");
    }

    const inicioTs = fechaBase.getTime() + inicioMin * 60000;
    const finTs = fechaBase.getTime() + finMin * 60000;
    const estadoInicial = estadoInicialTurno();

    const turnoRef = db.collection("turnos").doc();
    const bloques = bloquesDeTurno(horaInicio, duracionMin);
    const candados = bloques.map(hora => db.collection("turnos_ocupados").doc(idCandado(fecha, hora, agenda)));

    const datosTurno = {
        servicioId: servicioId || "general",
        servicioNombre: servicioNombre || "Servicio / Consulta",
        duracionMin: Number(duracionMin),
        precioEstimado: Number(precioEstimado || 0),
        fecha,
        horaInicio,
        horaFin: minutosAHora(finMin),
        inicioTs,
        finTs,
        nombre: nombre.trim().slice(0, 80),
        telefono: telefono.trim().slice(0, 30),
        detalleEquipo: detalleEquipo.trim().slice(0, 600),
        agenda,
        estado: estadoInicial,
        motivoRechazo: "",
        clienteUid: (typeof usuarioLogueado !== "undefined" && usuarioLogueado) ? usuarioLogueado.id : null,
        creadoEn: firebase.firestore.FieldValue.serverTimestamp()
    };

    // Transacción: lee TODOS los candados y, solo si están libres, crea el
    // turno y los candados juntos. Es atómico: si dos personas tocan el mismo
    // horario a la vez, una sola gana.
    await db.runTransaction(async (tx) => {
        const snaps = [];
        for (const ref of candados) snaps.push(await tx.get(ref));
        if (snaps.some(s => s.exists)) {
            throw new Error("Ese horario acaba de ser ocupado. Elegí otro, por favor.");
        }
        tx.set(turnoRef, datosTurno);
        candados.forEach((ref, i) => {
            tx.set(ref, {
                turnoId: turnoRef.id,
                fecha,
                hora: bloques[i],
                horaInicio,
                horaFin: minutosAHora(finMin),
                agenda
            });
        });
    });

    // Si es modo híbrido y el cliente quiso combinar con productos, se suma
    // una línea de turno al carrito (sin descontar stock).
    if (agregarAlCarritoHibrido && typeof cart !== "undefined") {
        const yaEsta = cart.some(x => x.esTurno && x.turnoId === turnoRef.id);
        if (!yaEsta) {
            cart.push({
                id: `turno_${turnoRef.id}`,
                nombre: `Turno: ${servicioNombre} (${formatearFechaTurno(fecha)} ${horaInicio} hs)`,
                precio: Number(precioEstimado || 0),
                precio_may: Number(precioEstimado || 0),
                qty: 1,
                esTurno: true,
                turnoId: turnoRef.id,
                detalleEquipo: detalleEquipo.trim()
            });
            if (typeof updateCartUI === "function") updateCartUI();
        }
    }

    return { turnoId: turnoRef.id, estado: estadoInicial, fecha, horaInicio };
}

async function liberarCandadosTurno(t) {
    if (!t || !t.fecha || !t.horaInicio) return [];
    const agenda = t.agenda || "general";
    const bloques = bloquesDeTurno(t.horaInicio, t.duracionMin || 30);
    const refs = bloques.map(hora => db.collection("turnos_ocupados").doc(idCandado(t.fecha, hora, agenda)));
    const batch = db.batch();
    refs.forEach(ref => batch.delete(ref));
    await batch.commit();
    return refs;
}

// Vuelve a tomar los candados de un turno (por ejemplo si el admin lo
// reactiva después de haberlo rechazado). Devuelve false si otro turno ya
// se quedó con alguno de esos bloques.
async function ocuparCandadosTurno(t) {
    if (!t || !t.fecha || !t.horaInicio) return true;
    const agenda = t.agenda || "general";
    const bloques = bloquesDeTurno(t.horaInicio, t.duracionMin || 30);
    const refs = bloques.map(hora => db.collection("turnos_ocupados").doc(idCandado(t.fecha, hora, agenda)));
    const snaps = await Promise.all(refs.map(ref => ref.get()));
    const ajeno = snaps.find(s => s.exists && s.data().turnoId && s.data().turnoId !== t.id);
    if (ajeno) return false;

    const horaFin = t.horaFin || minutosAHora(horaAMinutos(t.horaInicio) + Number(t.duracionMin || 30));
    const batch = db.batch();
    let escrituras = 0;
    refs.forEach((ref, i) => {
        if (!snaps[i].exists) {
            batch.set(ref, {
                turnoId: t.id,
                fecha: t.fecha,
                hora: bloques[i],
                horaInicio: t.horaInicio,
                horaFin,
                agenda
            });
            escrituras++;
        }
    });
    if (escrituras) await batch.commit();
    return true;
}

async function cambiarEstadoTurno(turnoId, nuevoEstado) {
    if (!ESTADOS_TURNO.some(e => e.id === nuevoEstado)) return;
    try {
        const turnoRef = db.collection("turnos").doc(turnoId);
        const snap = await turnoRef.get();
        if (!snap.exists) return;
        const t = { id: turnoId, ...snap.data() };

        let motivoRechazo = t.motivoRechazo || "";
        if (nuevoEstado === "rechazado") {
            const motivo = prompt("Motivo del rechazo/cancelación (ej: sin repuesto, horario no disponible):", motivoRechazo || "");
            if (motivo === null) return;
            motivoRechazo = motivo.trim().slice(0, 300);
        }

        // Reactivar un turno rechazado: primero verificamos que el horario
        // siga libre y volvemos a crear los candados.
        if (t.estado === "rechazado" && nuevoEstado !== "rechazado") {
            const ok = await ocuparCandadosTurno(t);
            if (!ok) {
                alert("No se puede reactivar: otro turno ya ocupa ese horario. Elegí otro horario o rechazalo de nuevo.");
                return;
            }
        }

        const batch = db.batch();
        batch.update(turnoRef, {
            estado: nuevoEstado,
            motivoRechazo,
            estadoActualizadoEn: firebase.firestore.FieldValue.serverTimestamp()
        });
        await batch.commit();

        // Al rechazar/cancelar se liberan TODOS los bloques del turno para
        // que otro cliente pueda reservar ese horario.
        if (nuevoEstado === "rechazado") {
            await liberarCandadosTurno(t);
        }

        if (typeof showToast === "function") showToast("Estado del turno actualizado");
    } catch (e) {
        console.error(e);
        alert("Error al actualizar turno: " + (e.message || e));
    }
}

function notificarTurnoWhatsapp(turnoId) {
    const t = turnosAdminList.find(x => x.id === turnoId);
    if (!t) return;
    const info = estadoTurnoInfo(t.estado);
    const telefono = String(t.telefono || "").replace(/[^0-9]/g, "");
    const texto = [
        `Hola ${t.nombre || ""}! 👋`,
        `Te escribimos por tu turno de *${t.servicioNombre || "servicio"}*.`,
        `📅 Fecha: ${formatearFechaTurno(t.fecha)}`,
        `🕒 Hora: ${t.horaInicio} hs`,
        `${info.icon} Estado: ${info.label}`,
        t.motivoRechazo ? `📝 Motivo: ${t.motivoRechazo}` : "",
        "",
        `Código de turno: ${String(t.id).slice(0, 8).toUpperCase()}`,
        `— ${STORE_CONFIG.storeName || "La tienda"}`
    ].filter(Boolean).join("\n");
    window.open(`https://wa.me/${telefono}?text=${encodeURIComponent(texto)}`, "_blank");
}

// ==================== CATÁLOGO PÚBLICO DE SERVICIOS ====================

function renderCatalogoServicios() {
    const cont = document.getElementById("serviciosGrid");
    if (!cont) return;
    if (!turnosHabilitados()) {
        cont.innerHTML = "";
        return;
    }

    const seccion = document.getElementById("turnosSection");
    const activos = serviciosCatalogo.filter(s => s.activo !== false);
    if (!activos.length) {
        // Si todavía no hay servicios, a los clientes no se les muestra una
        // sección vacía. El admin sí ve el aviso para que sepa qué cargar.
        const adminActual = (typeof esAdmin !== "undefined") && esAdmin;
        if (!adminActual) {
            cont.innerHTML = "";
            if (seccion) seccion.style.display = "none";
            return;
        }
        cont.innerHTML = `<div class="servicios-vacio">
            <div style="font-size:36px; margin-bottom:8px;">🛠️</div>
            <b>Todavía no hay servicios cargados.</b>
            <p>Agregá el primero desde el panel → pestaña TURNOS.</p>
        </div>`;
        return;
    }
    if (seccion) seccion.style.display = "";

    const pausada = !!(STORE_CONFIG && STORE_CONFIG.pausada);
    cont.innerHTML = activos.map(s => {
        const precio = Number(s.precio || 0);
        const duracion = Number(s.duracionMin || 30);
        return `<article class="servicio-card">
            <div class="servicio-card-top">
                <span class="servicio-rubro">${escHtml(s.rubro || "Servicio")}</span>
                <span class="servicio-dur">⏱ ${duracion} min</span>
            </div>
            <h3 class="servicio-nombre">${escHtml(s.nombre || "Servicio")}</h3>
            <p class="servicio-desc">${escHtml(s.descripcion || "Reservá tu turno y te confirmamos el horario.")}</p>
            <div class="servicio-card-bottom">
                <div>
                    <small class="servicio-precio-label">Precio estimado</small>
                    <div class="servicio-precio">${precio > 0 ? monedaTurno(precio) : "A cotizar"}</div>
                </div>
                <button type="button" class="btn-servicio" ${pausada ? "disabled" : ""} onclick="abrirModalReservaTurno('${s.id}')">
                    ${pausada ? "Pausado" : "Reservar turno"}
                </button>
            </div>
        </article>`;
    }).join("");
}

function renderDiasRapidos(seleccionado) {
    const cont = document.getElementById("turnoDiasRapidos");
    if (!cont) return;
    const base = new Date();
    const chips = [];
    for (let i = 0; i < 14 && chips.length < 7; i++) {
        const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i);
        const ymd = ymdLocal(d);
        if (!diaHabilitado(ymd)) continue;
        const activo = ymd === seleccionado;
        chips.push(`<button type="button" class="turno-dia-chip ${activo ? "activo" : ""}" onclick="elegirFechaTurno('${ymd}')">
            <span>${DIAS_SEMANA[d.getDay()]}</span>
            <b>${d.getDate()}</b>
        </button>`);
    }
    cont.innerHTML = chips.join("");
}

function elegirFechaTurno(fecha) {
    const input = document.getElementById("turnoFechaInput");
    if (!input) return;
    input.value = fecha;
    renderDiasRapidos(fecha);
    cargarSlotsEnModal();
}

function abrirModalReservaTurno(servicioId) {
    if (!turnosHabilitados()) return;
    const activos = serviciosCatalogo.filter(x => x.activo !== false);
    // Si el botón general "Sacar turno" se toca sin elegir servicio, abrimos
    // el primero disponible; si no hay ninguno, queda la consulta general.
    if (!servicioId && activos.length) servicioId = activos[0].id;
    const s = activos.find(x => x.id === servicioId) || {
        id: "general",
        nombre: "Turno / Consulta general",
        duracionMin: 30,
        precio: 0,
        agenda: "general",
        rubro: "Consulta",
        descripcion: "Elegí día y horario y te confirmamos."
    };
    const modal = document.getElementById("reservaTurnoModal");
    if (!modal) return;

    document.getElementById("turnoServicioId").value = s.id;
    document.getElementById("turnoServicioNombre").innerText = s.nombre || "Turno / Consulta";
    document.getElementById("turnoServicioDuracion").value = s.duracionMin || 30;
    document.getElementById("turnoServicioPrecio").value = s.precio || 0;
    document.getElementById("turnoServicioAgenda").value = s.agenda || "general";

    const meta = document.getElementById("turnoServicioMeta");
    if (meta) {
        const precio = Number(s.precio || 0);
        meta.innerText = [
            `${Number(s.duracionMin || 30)} min`,
            s.rubro || "Servicio",
            precio > 0 ? monedaTurno(precio) : "A cotizar"
        ].join(" · ");
    }

    const hoy = hoyYMD();
    const fechaInput = document.getElementById("turnoFechaInput");
    const fechaElegida = proximoDiaHabilitado(hoy);
    fechaInput.min = hoy;
    fechaInput.value = fechaElegida;
    renderDiasRapidos(fechaElegida);

    if (typeof usuarioLogueado !== "undefined" && usuarioLogueado) {
        document.getElementById("turnoClienteNombre").value = usuarioLogueado.user || usuarioLogueado.nombre || "";
        document.getElementById("turnoClienteTel").value = usuarioLogueado.tel || "";
    }

    const hibrido = document.getElementById("turnoHibridoWrap");
    if (hibrido) hibrido.style.display = modoTiendaActual() === "hibrido" ? "flex" : "none";
    const chk = document.getElementById("turnoSumarCarrito");
    if (chk) chk.checked = false;

    const info = document.getElementById("turnoInfoAprobacion");
    if (info) {
        info.innerText = configTurnos().aprobacion === "automatica"
            ? "✅ Este local confirma los turnos automáticamente al reservar."
            : "⏳ El local va a revisar la solicitud y te confirmará el turno.";
    }

    const error = document.getElementById("turnoError");
    if (error) { error.style.display = "none"; error.innerText = ""; }

    const btn = document.getElementById("btnConfirmarTurno");
    if (btn) { btn.disabled = false; btn.innerText = "CONFIRMAR SOLICITUD DE TURNO"; }

    document.getElementById("turnoHoraSeleccionada").value = "";
    cargarSlotsEnModal();
    if (typeof openModal === "function") openModal("reservaTurnoModal");
    else modal.style.display = "flex";
}

async function cargarSlotsEnModal() {
    const fecha = (document.getElementById("turnoFechaInput") || {}).value || "";
    const duracion = Number((document.getElementById("turnoServicioDuracion") || {}).value || 30);
    const agenda = (document.getElementById("turnoServicioAgenda") || {}).value || "general";
    const grid = document.getElementById("turnoHorariosGrid");
    const hidden = document.getElementById("turnoHoraSeleccionada");
    if (!grid || !hidden) return;
    hidden.value = "";
    renderDiasRapidos(fecha);

    if (!fecha) {
        grid.innerHTML = `<span class="turno-slot-vacio">Elegí una fecha para ver los horarios.</span>`;
        return;
    }
    if (!diaHabilitado(fecha)) {
        grid.innerHTML = `<span class="turno-slot-vacio">El local no atiende los ${DIAS_SEMANA_LARGO[diaSemanaDeYMD(fecha)].toLowerCase()}. Elegí otro día.</span>`;
        return;
    }

    grid.innerHTML = `<span class="turno-slot-vacio">Buscando horarios...</span>`;
    try {
        const slots = await obtenerHorariosDisponibles(fecha, duracion, agenda);
        const libres = slots.filter(sl => sl.disponible);
        if (!libres.length) {
            grid.innerHTML = `<span class="turno-slot-vacio">No quedan horarios libres para ese día. Probá con otra fecha.</span>`;
            return;
        }
        grid.innerHTML = slots.map(sl => `
            <button type="button" class="turno-slot ${sl.disponible ? "" : "ocupado"}"
                ${sl.disponible ? "" : "disabled"}
                onclick="seleccionarHoraTurno('${sl.hora}', this)">
                ${sl.hora}
            </button>
        `).join("");
    } catch (e) {
        console.error(e);
        grid.innerHTML = `<span class="turno-slot-vacio" style="color:var(--danger);">No se pudieron cargar los horarios. Revisá las reglas de Firestore o probá de nuevo.</span>`;
    }
}

function seleccionarHoraTurno(hora, btn) {
    const hidden = document.getElementById("turnoHoraSeleccionada");
    if (hidden) hidden.value = hora;
    document.querySelectorAll("#turnoHorariosGrid .turno-slot").forEach(b => b.classList.remove("seleccionado"));
    if (btn) btn.classList.add("seleccionado");
}

async function confirmarReservaTurnoForm() {
    const btn = document.getElementById("btnConfirmarTurno");
    const error = document.getElementById("turnoError");
    const setError = (msg) => {
        if (!error) return;
        error.innerText = msg;
        error.style.display = msg ? "block" : "none";
    };
    setError("");

    const hora = (document.getElementById("turnoHoraSeleccionada") || {}).value || "";
    if (!hora) return setError("Elegí un horario disponible antes de confirmar.");

    if (btn) { btn.disabled = true; btn.innerText = "Reservando..."; }
    try {
        const esHibrido = modoTiendaActual() === "hibrido";
        const sumarCarrito = esHibrido && !!(document.getElementById("turnoSumarCarrito") || {}).checked;

        const res = await reservarTurnoCliente({
            servicioId: document.getElementById("turnoServicioId").value,
            servicioNombre: document.getElementById("turnoServicioNombre").innerText,
            duracionMin: document.getElementById("turnoServicioDuracion").value,
            precioEstimado: document.getElementById("turnoServicioPrecio").value,
            agenda: document.getElementById("turnoServicioAgenda").value,
            fecha: document.getElementById("turnoFechaInput").value,
            horaInicio: hora,
            nombre: document.getElementById("turnoClienteNombre").value,
            telefono: document.getElementById("turnoClienteTel").value,
            detalleEquipo: document.getElementById("turnoDetalleEquipo").value,
            agregarAlCarritoHibrido: sumarCarrito
        });

        if (typeof closeAll === "function") closeAll();
        const estado = res.estado === "aprobado" ? "✅ ¡Turno confirmado!" : "⏳ Solicitud de turno enviada";
        const detalle = res.estado === "aprobado"
            ? "Te esperamos en el local."
            : "El local la va a revisar y te confirmará a la brevedad.";
        alert(`${estado}\n📅 ${formatearFechaTurno(res.fecha)} — ${res.horaInicio} hs\n\n${detalle}\n\nCódigo de turno: ${String(res.turnoId).slice(0, 8).toUpperCase()}`);
        if (sumarCarrito) {
            if (typeof openCart === "function") openCart();
            else if (typeof toggleCart === "function") toggleCart();
        }
    } catch (e) {
        console.error(e);
        setError(e.message || "No se pudo reservar el turno.");
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = "CONFIRMAR SOLICITUD DE TURNO"; }
    }
}

// ==================== MIS TURNOS (CLIENTE LOGUEADO) ====================

function renderEstadoTurnoHTML(estadoActual) {
    const estado = estadoActual || "en_espera";
    if (estado === "rechazado") {
        return `<div class="estado-rechazado">❌ Turno rechazado / cancelado</div>`;
    }
    const pasos = ESTADOS_TURNO.filter(e => e.id !== "rechazado");
    const idx = Math.max(0, pasos.findIndex(e => e.id === estado));
    return `<div class="estado-pedido-track">
        ${pasos.map((e, i) => `
            <div class="estado-pedido-step ${i <= idx ? "activo" : ""}">
                <span class="estado-pedido-dot">${i < idx ? "✓" : e.icon}</span>
                <span class="estado-pedido-label">${e.corto}</span>
            </div>
            ${i < pasos.length - 1 ? `<div class="estado-pedido-line ${i < idx ? "activo" : ""}"></div>` : ""}
        `).join("")}
    </div>`;
}

async function verMisTurnos() {
    const cont = document.getElementById("misTurnosList");
    if (!cont) return;
    if (typeof usuarioLogueado === "undefined" || !usuarioLogueado) {
        alert("Iniciá sesión para ver tus turnos.");
        return;
    }
    cont.innerHTML = '<p style="opacity:0.5; text-align:center; padding:20px;">Cargando turnos...</p>';
    try {
        const snap = await db.collection("turnos").where("clienteUid", "==", usuarioLogueado.id).get();
        const propios = snap.docs.map(d => ({ id: d.id, ...d.data() }))
            .sort((a, b) => (b.inicioTs || 0) - (a.inicioTs || 0));
        if (!propios.length) {
            cont.innerHTML = '<p style="opacity:0.5; text-align:center; padding:20px;">Todavía no pediste ningún turno.</p>';
            return;
        }
        cont.innerHTML = propios.map(t => {
            const info = estadoTurnoInfo(t.estado);
            return `<div class="admin-item" style="flex-direction:column; align-items:flex-start; gap:6px;">
                <div class="flex-between" style="width:100%;">
                    <b style="color:var(--accent);">📅 ${formatearFechaTurno(t.fecha)} — ${escHtml(t.horaInicio)} hs</b>
                    <span class="turno-status-pill ${t.estado === "rechazado" ? "estado-rechazado-pill" : ""}">${info.icon} ${info.corto}</span>
                </div>
                <div style="font-size:13px; font-weight:700;">${escHtml(t.servicioNombre || "Servicio")}</div>
                ${t.detalleEquipo ? `<div style="font-size:12px; opacity:0.75;">📝 ${escHtml(t.detalleEquipo)}</div>` : ""}
                ${renderEstadoTurnoHTML(t.estado)}
                ${t.motivoRechazo ? `<div style="font-size:12px; color:var(--danger);">Motivo: ${escHtml(t.motivoRechazo)}</div>` : ""}
                <small style="opacity:0.5;">Código: ${String(t.id).slice(0, 8).toUpperCase()}</small>
            </div>`;
        }).join("");
    } catch (e) {
        console.error(e);
        cont.innerHTML = '<p style="opacity:0.5; text-align:center; padding:20px;">No pudimos cargar tus turnos.</p>';
    }
}

// ==================== ADMIN: SERVICIOS ====================

function limpiarServicioAdmin() {
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    setVal("srvId", "");
    setVal("srvNombre", "");
    setVal("srvRubro", "");
    setVal("srvDuracion", "30");
    setVal("srvPrecio", "0");
    setVal("srvAgenda", "general");
    setVal("srvDescripcion", "");
}

function editarServicioAdmin(id) {
    const s = serviciosCatalogo.find(x => x.id === id);
    if (!s) return;
    const setVal = (elId, v) => { const el = document.getElementById(elId); if (el) el.value = v; };
    setVal("srvId", s.id);
    setVal("srvNombre", s.nombre || "");
    setVal("srvRubro", s.rubro || "");
    setVal("srvDuracion", s.duracionMin || 30);
    setVal("srvPrecio", s.precio || 0);
    setVal("srvAgenda", s.agenda || "general");
    setVal("srvDescripcion", s.descripcion || "");
    const form = document.getElementById("srvNombre");
    if (form) form.focus();
}

async function guardarServicioAdmin() {
    const id = (document.getElementById("srvId") || {}).value || "";
    const nombre = ((document.getElementById("srvNombre") || {}).value || "").trim();
    if (!nombre) return alert("Ingresá el nombre del servicio.");

    const datos = {
        nombre: nombre.slice(0, 100),
        rubro: ((document.getElementById("srvRubro") || {}).value || "").trim().slice(0, 60),
        duracionMin: Math.max(5, Number((document.getElementById("srvDuracion") || {}).value || 30)),
        precio: Math.max(0, Number((document.getElementById("srvPrecio") || {}).value || 0)),
        descripcion: ((document.getElementById("srvDescripcion") || {}).value || "").trim().slice(0, 400),
        agenda: ((document.getElementById("srvAgenda") || {}).value || "").trim().slice(0, 60) || "general"
    };

    try {
        if (id) {
            await db.collection("servicios").doc(id).update(datos);
            if (typeof showToast === "function") showToast("Servicio actualizado");
        } else {
            await db.collection("servicios").add({
                ...datos,
                activo: true,
                creadoEn: firebase.firestore.FieldValue.serverTimestamp()
            });
            if (typeof showToast === "function") showToast("Servicio agregado");
        }
        limpiarServicioAdmin();
    } catch (e) {
        console.error(e);
        alert("No se pudo guardar el servicio: " + (e.message || e));
    }
}

async function toggleServicioActivo(id, activo) {
    try { await db.collection("servicios").doc(id).update({ activo: !!activo }); }
    catch (e) { console.error(e); alert("No se pudo cambiar el estado del servicio."); }
}

async function eliminarServicioAdmin(id) {
    if (!confirm("¿Eliminar este servicio? Los turnos ya reservados no se borran.")) return;
    try { await db.collection("servicios").doc(id).delete(); }
    catch (e) { console.error(e); alert("No se pudo eliminar el servicio."); }
}

function renderAdmServicios() {
    const cont = document.getElementById("admListServicios");
    if (!cont) return;
    if (!serviciosCatalogo.length) {
        cont.innerHTML = `<p style="opacity:0.5; text-align:center; padding:24px;">Sin servicios cargados. Agregá el primero arriba.</p>`;
        return;
    }
    cont.innerHTML = serviciosCatalogo.map(s => {
        const activo = s.activo !== false;
        return `<div class="admin-item servicio-admin-item">
            <div style="flex:1; min-width:0;">
                <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                    <b>${escHtml(s.nombre || "Servicio")}</b>
                    <span class="turno-mini-tag">${escHtml(s.rubro || "General")}</span>
                    <span class="turno-status-pill ${activo ? "" : "estado-rechazado-pill"}">${activo ? "Activo" : "Pausado"}</span>
                </div>
                <div style="font-size:12px; opacity:0.7; margin-top:4px;">
                    ⏱ ${Number(s.duracionMin || 30)} min · ${Number(s.precio || 0) > 0 ? monedaTurno(s.precio) : "A cotizar"} · Agenda: ${escHtml(s.agenda || "general")}
                </div>
                ${s.descripcion ? `<div style="font-size:12px; opacity:0.6; margin-top:4px;">${escHtml(s.descripcion)}</div>` : ""}
            </div>
            <div class="servicio-admin-acciones">
                <button type="button" onclick="editarServicioAdmin('${s.id}')" title="Editar">✏️</button>
                <button type="button" onclick="toggleServicioActivo('${s.id}', ${activo ? "false" : "true"})" title="${activo ? "Pausar" : "Activar"}">${activo ? "⏸️" : "▶️"}</button>
                <button type="button" class="peligro" onclick="eliminarServicioAdmin('${s.id}')" title="Eliminar">🗑️</button>
            </div>
        </div>`;
    }).join("");
}

// ==================== ADMIN: TURNOS ====================

function filtrarTurnosAdmin(valor) {
    turnosFiltroActual = valor || "todos";
    renderAdmTurnos();
}

function buscarTurnosAdmin(valor) {
    turnosBusquedaActual = String(valor || "").toLowerCase().trim();
    renderAdmTurnos();
}

function turnosFiltrados() {
    const hoy = hoyYMD();
    let lista = [...turnosAdminList];
    if (turnosFiltroActual === "hoy") lista = lista.filter(t => t.fecha === hoy);
    else if (turnosFiltroActual !== "todos") lista = lista.filter(t => (t.estado || "en_espera") === turnosFiltroActual);

    if (turnosBusquedaActual) {
        lista = lista.filter(t =>
            String(t.nombre || "").toLowerCase().includes(turnosBusquedaActual) ||
            String(t.telefono || "").toLowerCase().includes(turnosBusquedaActual) ||
            String(t.servicioNombre || "").toLowerCase().includes(turnosBusquedaActual)
        );
    }

    // Pendientes y "hoy": primero los más próximos. Resto: más recientes.
    if (turnosFiltroActual === "hoy" || turnosFiltroActual === "en_espera") {
        lista.sort((a, b) => (a.inicioTs || 0) - (b.inicioTs || 0));
    } else {
        lista.sort((a, b) => (b.inicioTs || 0) - (a.inicioTs || 0));
    }
    return lista;
}

function renderResumenTurnosAdmin() {
    const cont = document.getElementById("turnosAdminResumen");
    if (!cont) return;
    const hoy = hoyYMD();
    const pendientes = turnosAdminList.filter(t => (t.estado || "en_espera") === "en_espera").length;
    const hoyCount = turnosAdminList.filter(t => t.fecha === hoy).length;
    const aprobados = turnosAdminList.filter(t => (t.estado || "") === "aprobado").length;
    const listos = turnosAdminList.filter(t => (t.estado || "") === "listo").length;
    cont.innerHTML = `
        <div class="turno-stat"><small>PENDIENTES</small><b>${pendientes}</b></div>
        <div class="turno-stat"><small>HOY</small><b>${hoyCount}</b></div>
        <div class="turno-stat"><small>APROBADOS</small><b>${aprobados}</b></div>
        <div class="turno-stat"><small>LISTOS</small><b>${listos}</b></div>
    `;
}

function renderAdmTurnos() {
    renderResumenTurnosAdmin();
    const cont = document.getElementById("admListTurnos");
    if (!cont) return;

    const lista = turnosFiltrados();
    if (!lista.length) {
        cont.innerHTML = `<p style="opacity:0.5; text-align:center; padding:30px;">No hay turnos para este filtro.</p>`;
        return;
    }

    const hoy = hoyYMD();
    cont.innerHTML = lista.map(t => {
        const info = estadoTurnoInfo(t.estado);
        const esRechazado = t.estado === "rechazado";
        const esHoy = t.fecha === hoy;
        const tel = String(t.telefono || "").replace(/[^0-9]/g, "");
        const acciones = [];
        if (t.estado === "en_espera") acciones.push(`<button type="button" class="turno-accion ok" onclick="cambiarEstadoTurno('${t.id}', 'aprobado')">✅ Aprobar</button>`);
        if (t.estado === "aprobado") acciones.push(`<button type="button" class="turno-accion" onclick="cambiarEstadoTurno('${t.id}', 'en_proceso')">🔧 En proceso</button>`);
        if (t.estado === "en_proceso") acciones.push(`<button type="button" class="turno-accion ok" onclick="cambiarEstadoTurno('${t.id}', 'listo')">🎉 Listo</button>`);
        if (!esRechazado) acciones.push(`<button type="button" class="turno-accion danger" onclick="cambiarEstadoTurno('${t.id}', 'rechazado')">❌ Rechazar</button>`);

        return `<div class="turno-admin-card ${esHoy ? "es-hoy" : ""}">
            <div class="turno-admin-top">
                <div style="min-width:0;">
                    <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                        <b class="turno-admin-fecha">${esHoy ? "HOY · " : ""}${formatearFechaTurno(t.fecha)}</b>
                        <span class="turno-hora-badge">${escHtml(t.horaInicio)} hs</span>
                        <span class="turno-status-pill ${esRechazado ? "estado-rechazado-pill" : ""}">${info.icon} ${info.label}</span>
                    </div>
                    <div class="turno-admin-servicio">${escHtml(t.servicioNombre || "Servicio")} <span style="opacity:0.55;">· ${Number(t.duracionMin || 30)} min</span></div>
                </div>
                <select class="turno-estado-select" onchange="cambiarEstadoTurno('${t.id}', this.value)">
                    ${ESTADOS_TURNO.map(e => `<option value="${e.id}" ${(t.estado || "en_espera") === e.id ? "selected" : ""}>${e.icon} ${e.label}</option>`).join("")}
                </select>
            </div>

            <div class="turno-admin-cliente">
                <span>👤 ${escHtml(t.nombre || "Sin nombre")}</span>
                <span>📱 ${escHtml(t.telefono || "Sin teléfono")}</span>
                <span style="opacity:0.45;">Código ${String(t.id).slice(0, 8).toUpperCase()}</span>
            </div>

            ${t.detalleEquipo ? `<div class="turno-admin-detalle">📝 ${escHtml(t.detalleEquipo)}</div>` : ""}
            ${t.motivoRechazo ? `<div class="turno-admin-detalle" style="color:var(--danger);">❌ Motivo: ${escHtml(t.motivoRechazo)}</div>` : ""}

            <div class="turno-admin-acciones">
                ${acciones.join("")}
                <a class="turno-accion wa" href="https://wa.me/${tel}" target="_blank" rel="noopener">💬 WhatsApp</a>
                <button type="button" class="turno-accion" onclick="notificarTurnoWhatsapp('${t.id}')">📨 Avisar estado</button>
            </div>
        </div>`;
    }).join("");
}
