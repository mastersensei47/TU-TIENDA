// ============================================================================
// TURNOS.JS — Gestión de Servicios, Turnos con Candado y Modo Híbrido
// Compatible con Firebase v9 compat y reglas de Firestore de TU-TIENDA
// ============================================================================

let serviciosCatalogo = [];
let turnosAdminList = [];
let unsubServicios = null;
let unsubTurnosAdmin = null;

const ESTADOS_TURNO = [
    { id: "en_espera", label: "En espera de aprobación", icon: "⏳" },
    { id: "aprobado",  label: "Aprobado / Confirmado",   icon: "✅" },
    { id: "en_proceso",label: "En proceso / Taller",     icon: "🔧" },
    { id: "listo",     label: "Listo / Completado",      icon: "🎉" },
    { id: "rechazado", label: "Rechazado / Cancelado",   icon: "❌" }
];

function iniciarListenersTurnos(esAdminActual) {
    if (!db) return;

    if (unsubServicios) unsubServicios();
    unsubServicios = db.collection("servicios").onSnapshot((snap) => {
        serviciosCatalogo = snap.docs
            .map(d => ({ id: d.id, ...d.data() }))
            .filter(s => s.activo !== false);
        renderCatalogoServicios();
        if (esAdminActual) renderAdmServicios();
    }, (err) => console.warn("Servicios listener:", err));

    if (esAdminActual) {
        if (unsubTurnosAdmin) unsubTurnosAdmin();
        unsubTurnosAdmin = db.collection("turnos")
            .orderBy("inicioTs", "desc")
            .limit(100)
            .onSnapshot((snap) => {
                turnosAdminList = snap.docs.map(d => ({ id: d.id, ...d.data() }));
                renderAdmTurnos();
            }, (err) => console.warn("Turnos admin listener:", err));
    }
}

function detenerListenersTurnos() {
    if (unsubServicios) { unsubServicios(); unsubServicios = null; }
    if (unsubTurnosAdmin) { unsubTurnosAdmin(); unsubTurnosAdmin = null; }
}

// ==================== UTILIDADES DE HORARIOS Y CANDADOS ====================

function horaASegundosMinutos(hhmm) {
    const [h, m] = String(hhmm || "09:00").split(":").map(Number);
    return (h * 60) + (m || 0);
}

function minutosAHora(totalMin) {
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function construirSlotId(fecha, horaInicio, agenda = "general") {
    return `${fecha}_${horaInicio.replace(":", "")}_${agenda}`;
}

async function obtenerHorariosDisponibles(fecha, duracionMin = 30, agenda = "general") {
    const cfgTurnos = (STORE_CONFIG && STORE_CONFIG.turnos) || {};
    const horaApertura = cfgTurnos.horaInicio || "09:00";
    const horaCierre = cfgTurnos.horaFin || "19:00";
    const intervalo = Number(cfgTurnos.intervaloMin || 30);

    const inicioDia = horaASegundosMinutos(horaApertura);
    const finDia = horaASegundosMinutos(horaCierre);

    // Consultar candados existentes para esa fecha y agenda
    const snap = await db.collection("turnos_ocupados")
        .where("fecha", "==", fecha)
        .where("agenda", "==", agenda)
        .get();

    const ocupados = new Set(snap.docs.map(d => d.data().hora));
    const slots = [];

    for (let min = inicioDia; min + Number(duracionMin) <= finDia; min += intervalo) {
        const hhmm = minutosAHora(min);
        slots.push({
            hora: hhmm,
            disponible: !ocupados.has(hhmm)
        });
    }
    return slots;
}

// ==================== RESERVAR TURNO (BATCH CON CANDADO) ====================

async function reservarTurnoCliente(datos) {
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

    const inicioMin = horaASegundosMinutos(horaInicio);
    const finMin = inicioMin + Number(duracionMin);
    const baseMs = new Date(`${fecha}T00:00:00`).getTime();
    const inicioTs = baseMs + inicioMin * 60000;
    const finTs = baseMs + finMin * 60000;

    const esAuto = STORE_CONFIG?.turnos?.aprobacion === "automatica";
    const estadoInicial = esAuto ? "aprobado" : "en_espera";

    const turnoRef = db.collection("turnos").doc();
    const slotId = construirSlotId(fecha, horaInicio, agenda);
    const slotRef = db.collection("turnos_ocupados").doc(slotId);

    // Verificar candado antes del batch
    const slotSnap = await slotRef.get();
    if (slotSnap.exists) {
        throw new Error("Ese horario acaba de ser ocupado. Elegí otro.");
    }

    const batch = db.batch();
    batch.set(turnoRef, {
        servicioId: servicioId || "general",
        servicioNombre: servicioNombre || "Servicio / Consulta",
        duracionMin: Number(duracionMin),
        precioEstimado: Number(precioEstimado || 0),
        fecha,
        horaInicio,
        inicioTs,
        finTs,
        nombre: nombre.trim().slice(0, 80),
        telefono: telefono.trim().slice(0, 30),
        detalleEquipo: detalleEquipo.trim().slice(0, 400),
        agenda,
        estado: estadoInicial,
        motivoRechazo: "",
        clienteUid: (typeof usuarioLogueado !== "undefined" && usuarioLogueado) ? usuarioLogueado.id : null,
        creadoEn: firebase.firestore.FieldValue.serverTimestamp()
    });

    batch.set(slotRef, {
        turnoId: turnoRef.id,
        fecha,
        hora: horaInicio,
        agenda
    });

    await batch.commit();

    // Si estamos en modo híbrido y el usuario quiere combinar con productos en el carrito
    if (agregarAlCarritoHibrido && typeof cart !== "undefined") {
        cart.push({
            id: `turno_${turnoRef.id}`,
            nombre: `📅 Turno: ${servicioNombre} (${fecha} ${horaInicio}hs)`,
            precio: Number(precioEstimado || 0),
            precio_may: Number(precioEstimado || 0),
            qty: 1,
            esTurno: true,
            turnoId: turnoRef.id,
            detalleEquipo: detalleEquipo.trim()
        });
        if (typeof updateCartUI === "function") updateCartUI();
    }

    return { turnoId: turnoRef.id, estado: estadoInicial, slotId };
}

// ==================== ADMIN: APROBAR / RECHAZAR / AVANZAR TURNO ====================

async function cambiarEstadoTurno(turnoId, nuevoEstado) {
    try {
        const turnoRef = db.collection("turnos").doc(turnoId);
        const snap = await turnoRef.get();
        if (!snap.exists) return;
        const t = snap.data();

        let motivoRechazo = t.motivoRechazo || "";
        if (nuevoEstado === "rechazado") {
            const motivo = prompt("Ingresá el motivo del rechazo/cancelación (ej: Sin repuesto, Horario no disponible):");
            if (motivo === null) return;
            motivoRechazo = motivo.trim();
        }

        const batch = db.batch();
        batch.update(turnoRef, { estado: nuevoEstado, motivoRechazo });

        // Si se rechaza/cancela, liberar el candado en turnos_ocupados para que otro cliente pueda reservar
        if (nuevoEstado === "rechazado") {
            const slotId = construirSlotId(t.fecha, t.horaInicio, t.agenda || "general");
            batch.delete(db.collection("turnos_ocupados").doc(slotId));
        }

        await batch.commit();
        if (typeof showToast === "function") showToast("Estado del turno actualizado");
    } catch (e) {
        console.error(e);
        alert("Error al actualizar turno: " + (e.message || e));
    }
}

// ==================== RENDER CATÁLOGO DE SERVICIOS (CLIENTE) ====================

function renderCatalogoServicios() {
    const cont = document.getElementById("serviciosGrid");
    if (!cont) return;

    if (serviciosCatalogo.length === 0) {
        cont.innerHTML = `<p style="opacity:0.6; text-align:center; padding:24px; grid-column:1/-1;">Todavía no hay servicios cargados para turnos.</p>`;
        return;
    }

    const moneda = (STORE_CONFIG && STORE_CONFIG.currency) || "$";
    cont.innerHTML = serviciosCatalogo.map(s => `
        <div class="prod-card" style="display:flex; flex-direction:column; justify-content:space-between;">
            <div>
                <span class="badge" style="background:var(--accent); color:#fff; font-size:11px; padding:3px 8px; border-radius:6px;">
                    ⏱️ ${s.duracionMin || 30} min ${s.rubro ? `• ${escHtml(s.rubro)}` : ""}
                </span>
                <h3 class="prod-title" style="margin-top:10px;">${escHtml(s.nombre)}</h3>
                <p style="font-size:13px; opacity:0.75; margin:6px 0 12px;">${escHtml(s.descripcion || "")}</p>
            </div>
            <div>
                <div class="price-val" style="margin-bottom:10px;">
                    ${Number(s.precio) > 0 ? `${moneda}${Number(s.precio).toLocaleString("es-AR")}` : "A cotizar / Diagnóstico"}
                </div>
                <button class="btn-add" onclick="abrirModalReservaTurno('${s.id}')">📅 Sacar turno</button>
            </div>
        </div>
    `).join("");
}

function abrirModalReservaTurno(servicioId) {
    const s = serviciosCatalogo.find(x => x.id === servicioId) || {
        id: "general", nombre: "Turno / Servicio Técnico", duracionMin: 30, precio: 0, agenda: "general"
    };
    const modal = document.getElementById("reservaTurnoModal");
    if (!modal) return;

    document.getElementById("turnoServicioId").value = s.id;
    document.getElementById("turnoServicioNombre").innerText = s.nombre;
    document.getElementById("turnoServicioDuracion").value = s.duracionMin || 30;
    document.getElementById("turnoServicioPrecio").value = s.precio || 0;
    document.getElementById("turnoServicioAgenda").value = s.agenda || "general";

    const hoy = new Date().toISOString().split("T")[0];
    const fechaInput = document.getElementById("turnoFechaInput");
    fechaInput.min = hoy;
    fechaInput.value = hoy;

    if (typeof usuarioLogueado !== "undefined" && usuarioLogueado) {
        document.getElementById("turnoClienteNombre").value = usuarioLogueado.user || "";
        document.getElementById("turnoClienteTel").value = usuarioLogueado.tel || "";
    }

    cargarSlotsEnModal();
    modal.style.display = "flex";
}

async function cargarSlotsEnModal() {
    const fecha = document.getElementById("turnoFechaInput").value;
    const duracion = Number(document.getElementById("turnoServicioDuracion").value || 30);
    const agenda = document.getElementById("turnoServicioAgenda").value || "general";
    const grid = document.getElementById("turnoHorariosGrid");
    document.getElementById("turnoHoraSeleccionada").value = "";

    grid.innerHTML = `<span style="opacity:0.6; font-size:13px;">Buscando horarios...</span>`;
    try {
        const slots = await obtenerHorariosDisponibles(fecha, duracion, agenda);
        grid.innerHTML = slots.map(sl => `
            <button type="button"
                ${sl.disponible ? "" : "disabled"}
                onclick="seleccionarHoraTurno('${sl.hora}', this)"
                style="padding:10px; border-radius:10px; border:1px solid rgba(255,255,255,0.15);
                       background:${sl.disponible ? "var(--card)" : "rgba(255,255,255,0.04)"};
                       color:${sl.disponible ? "var(--text)" : "rgba(255,255,255,0.3)"};
                       cursor:${sl.disponible ? "pointer" : "not-allowed"}; font-weight:700;">
                ${sl.hora}
            </button>
        `).join("");
    } catch (e) {
        grid.innerHTML = `<span style="color:var(--danger); font-size:13px;">No se pudieron cargar los horarios.</span>`;
    }
}

function seleccionarHoraTurno(hora, btn) {
    document.getElementById("turnoHoraSeleccionada").value = hora;
    document.querySelectorAll("#turnoHorariosGrid button").forEach(b => {
        b.style.outline = "none";
        if (!b.disabled) b.style.background = "var(--card)";
    });
    btn.style.background = "var(--accent)";
    btn.style.color = "#fff";
}

async function confirmarReservaTurnoForm() {
    const btn = document.getElementById("btnConfirmarTurno");
    btn.disabled = true;
    btn.innerText = "Reservando...";
    try {
        const esHibrido = (STORE_CONFIG && STORE_CONFIG.storeMode) === "hibrido";
        const sumarCarrito = esHibrido && document.getElementById("turnoSumarCarrito")?.checked;

        const res = await reservarTurnoCliente({
            servicioId: document.getElementById("turnoServicioId").value,
            servicioNombre: document.getElementById("turnoServicioNombre").innerText,
            duracionMin: document.getElementById("turnoServicioDuracion").value,
            precioEstimado: document.getElementById("turnoServicioPrecio").value,
            agenda: document.getElementById("turnoServicioAgenda").value,
            fecha: document.getElementById("turnoFechaInput").value,
            horaInicio: document.getElementById("turnoHoraSeleccionada").value,
            nombre: document.getElementById("turnoClienteNombre").value,
            telefono: document.getElementById("turnoClienteTel").value,
            detalleEquipo: document.getElementById("turnoDetalleEquipo").value,
            agregarAlCarritoHibrido: sumarCarrito
        });

        document.getElementById("reservaTurnoModal").style.display = "none";
        const msgEstado = res.estado === "aprobado"
            ? "✅ ¡Turno confirmado!"
            : "⏳ Solicitud de turno enviada (En espera de aprobación del local).";
        alert(`${msgEstado}\nCódigo de turno: ${res.turnoId}`);
    } catch (e) {
        alert(e.message || "No se pudo reservar el turno.");
    } finally {
        btn.disabled = false;
        btn.innerText = "Confirmar solicitud de turno";
    }
}

// ==================== ADMIN: CRUD DE SERVICIOS Y LISTADO DE TURNOS ====================

async function guardarServicioAdmin() {
    const nombre = document.getElementById("srvNombre").value.trim();
    if (!nombre) return alert("Ingresá el nombre del servicio.");
    await db.collection("servicios").add({
        nombre,
        rubro: document.getElementById("srvRubro").value.trim(),
        duracionMin: Number(document.getElementById("srvDuracion").value || 30),
        precio: Number(document.getElementById("srvPrecio").value || 0),
        descripcion: document.getElementById("srvDescripcion").value.trim(),
        agenda: document.getElementById("srvAgenda").value.trim() || "general",
        activo: true,
        creadoEn: firebase.firestore.FieldValue.serverTimestamp()
    });
    document.getElementById("srvNombre").value = "";
    document.getElementById("srvDescripcion").value = "";
    alert("✅ Servicio agregado.");
}

function renderAdmServicios() {
    const cont = document.getElementById("admListServicios");
    if (!cont) return;
    cont.innerHTML = serviciosCatalogo.map(s => `
        <div class="admin-item flex-between">
            <div>
                <b>${escHtml(s.nombre)}</b> (${s.duracionMin} min) — ${s.precio > 0 ? `$${s.precio}` : "A cotizar"}
                <div style="font-size:12px; opacity:0.7;">${escHtml(s.rubro || "")} • Agenda: ${escHtml(s.agenda || "general")}</div>
            </div>
            <button onclick="db.collection('servicios').doc('${s.id}').delete()" style="color:var(--danger); background:none; border:none; cursor:pointer;">🗑️</button>
        </div>
    `).join("") || `<p style="opacity:0.5; text-align:center;">Sin servicios cargados.</p>`;
}

function renderAdmTurnos() {
    const cont = document.getElementById("admListTurnos");
    if (!cont) return;
    cont.innerHTML = turnosAdminList.map(t => `
        <div class="admin-item" style="flex-direction:column; align-items:flex-start; gap:8px;">
            <div class="flex-between" style="width:100%;">
                <b>📅 ${escHtml(t.fecha)} — ${escHtml(t.horaInicio)}hs | ${escHtml(t.servicioNombre)}</b>
                <select onchange="cambiarEstadoTurno('${t.id}', this.value)" style="padding:6px 10px; border-radius:8px; background:var(--card); color:var(--text);">
                    ${ESTADOS_TURNO.map(e => `<option value="${e.id}" ${t.estado === e.id ? "selected" : ""}>${e.icon} ${e.label}</option>`).join("")}
                </select>
            </div>
            <div style="font-size:13px;">👤 ${escHtml(t.nombre)} • 📱 ${escHtml(t.telefono)}</div>
            ${t.detalleEquipo ? `<div style="font-size:12px; opacity:0.8; background:rgba(0,0,0,0.2); padding:8px; border-radius:8px; width:100%;">📝 ${escHtml(t.detalleEquipo)}</div>` : ""}
            ${t.motivoRechazo ? `<div style="font-size:12px; color:var(--danger);">Motivo rechazo: ${escHtml(t.motivoRechazo)}</div>` : ""}
        </div>
    `).join("") || `<p style="opacity:0.5; text-align:center;">No hay turnos registrados.</p>`;
}