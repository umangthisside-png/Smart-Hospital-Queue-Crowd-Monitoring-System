# AIoT Smart Hospital Queue & Crowd Monitoring System 

## Overview
This project is an AI-based Smart Hospital Queue and Crowd Monitoring System designed to collect real-time data from hardware (such as an ESP8266) and provide wait time predictions along with anomaly detection using Machine Learning. It ensures strict data integrity, device connectivity tracking, and responsive feedback to a frontend dashboard.

## Features
- **Real-Time Data Collection**: Interfaces with an ESP8266 via POST requests to continuously collect data such as RFID tags, people count, queue length, and wait times.
- **Machine Learning Engine**: Powered by `scikit-learn`, the system automatically trains models iteratively for wait-time predictions and checks for data point anomalies.
- **RESTful API**: Endpoints to track device connectivity statuses, fetch ML model readiness, and review historical sensor data.
- **Data Persistence**: Uses `pandas` to manage sensor data securely via a local dataset file (`data.csv`).
- **Flask Web Interface**: A web dashboard rendered dynamically to visualize system states, connection status, and predictive analytics.

## Project Structure
- `app.py`: The core Flask application providing the RESTful API endpoints and web views.
- `ml_engine.py`: Handles prediction modeling and continuous training checks using `scikit-learn` algorithms.
- `data_handler.py`: Data ingestion logic and management, saving sensor arrays locally.
- `config.py`: Centralized application configuration supporting `.env` variables (host, port, timeout limits).
- `esp8266/`: Folder containing the microcontroller source code (Arduino `.ino` file) to pull sensor metrics.
- `static/` & `templates/`: Assets and layout files supporting the responsive frontend application.
- `requirements.txt`: Defines necessary Python package dependencies.

## Requirements
- Python 3.8+ (or appropriate Python environment)
- Flask
- pandas
- scikit-learn
- python-dotenv
- numpy

## Installation and Setup
1. Open up a terminal and navigate to your project directory.
2. Activate your virtual environment (already located at `venv/`). For example, on macOS:
   ```bash
   source venv/bin/activate
   ```
3. Install or verify required dependencies are met:
   ```bash
   pip install -r requirements.txt
   ```
4. If you have any custom configurations, place them in the `.env` file in the root directory. Review `config.py` for the needed environmental variables.

## Running the Application
1. Start the Flask server:
   ```bash
   python app.py
   ```
2. Navigate to `http://localhost:5000` (or your defined `HOST`:\`PORT\`) to see the frontend dashboard.
3. **Hardware Integration**: Within the `esp8266` folder, flash the `.ino` code to your ESP8266 microdevice, ensuring the correct server IP configuration matches your running backend.
4. As the ESP device posts validated JSON data to the `/sensor` route, the database updates, and the internal ML engine will train itself automatically once the `MIN_DATA_THRESHOLD` parameter count is reached.
