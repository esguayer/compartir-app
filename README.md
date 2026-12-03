# Compartir

Gestor de textos y archivos para el teléfono, con títulos, categorías de colores y búsqueda.
Es una app web instalable (PWA) que funciona sin conexión: todo se guarda en el dispositivo (IndexedDB).

- **Sincronización (opcional):** ícono de nube. Los datos se guardan en un repositorio *privado* de GitHub del
  usuario (`datos.json` + `archivos/`), usando un token de acceso limitado a ese repositorio. Cada dispositivo
  conectado ve lo mismo; sin internet se guarda localmente y se envía al volver la conexión.

- **Instalar:** abre la página en Chrome para Android y toca ⋮ → *Instalar app*.
- **Desde otras apps:** una vez instalada aparece en el menú *Compartir* de Android.
- **Copia de seguridad:** ícono de caja → exportar (archivo `.json`) o importar.
